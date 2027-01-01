/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it } from 'vitest';
import { createInboxCaseStore, type InboxCase } from '../inbox/case-store.js';
import { InboxEvents } from '../inbox/events.js';
import { inboxExpectedHeadCurrent } from '../inbox/expected-head.js';
import { listenForInboxTest } from '../inbox/inbox-fixtures.test-helper.js';
import { registerInboxAgentCaseRoutes } from './inbox-agent-cases.js';
const FIX_CI_PLAN = {
  action: 'dispatch_playbook' as const,
  playbookId: 'fix_ci',
  targetSessionId: 's',
  settingsRevision: 1,
  reason: 'ci',
  expectedOutcome: 'green',
};

const cancelBody = (revision: number, expectedHead?: string) => ({
  revision,
  choice: 'cancel' as const,
  ...(expectedHead ? { expectedHead } : {}),
});

const asHttpError = (e: unknown) =>
  e as { status?: number; body?: { code?: string } };

const base = '/daemon/inbox/agent/cases';
const headers = { Authorization: 'Bearer test', 'x-gate': 'yes' };
let dir: string;
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
async function setup(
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
  const http = request(await listenForInboxTest(app));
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
async function withClientDispose(
  client: { dispose: () => void },
  run: () => Promise<void>,
) {
  try {
    await run();
  } finally {
    client.dispose();
  }
}

it('gates requests and rechecks visibility on every endpoint', async () => {
  const { access, http, id, post, body } = await setup();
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
  const { http, id } = await setup();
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
  const { post, body, access, store, id, http } = await setup();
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
  const { post, postTo, body, access, store, id, signal } = await setup();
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
  const { post, body, id, store } = await setup((decision) =>
    seen.push(decision),
  );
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
  const { post, body } = await setup();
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
    const { post, body, access } = await setup();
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
  const { post, body, access, http, store } = await setup();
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
  const { http, id, store, signal } = await setup();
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
  const { post, body, store, id } = await setup();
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

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

type PrInfo = Parameters<InboxEvents['prs']>[2][number];

function prForHead(headSha: string, number = 7): PrInfo {
  return {
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state: 'open',
    activity: {
      observedAt: new Date().toISOString(),
      commentsObservedAt: new Date().toISOString(),
      headSha,
      checks: 'failing',
      failingChecksTotal: 1,
      failingChecks: ['unit'],
    },
  };
}

async function setupHeadGuardedClient(
  historySize = 0,
  captureDecision?: Parameters<
    typeof registerInboxAgentCaseRoutes
  >[1]['captureDecision'],
) {
  dir = mkdtempSync(join(tmpdir(), 'cases-head-guard-'));
  const file = join(dir, 'state');
  if (historySize) {
    // Seed once to avoid flushing the growing journal twice per historical case.
    const history = Array.from({ length: historySize }, (_, i) => {
      const eventRefs = [{ id: `hist-${i}`, version: 'v1' }];
      return {
        case: {
          id: randomUUID(),
          workspaceId: 'w',
          correlationKey: JSON.stringify([
            'w',
            'pr',
            'github.com/o/r',
            1000 + i,
          ]),
          eventRefs,
          policyIds: [],
          state: 'cancelled',
          title: 'old PR',
          summary: 'old PR',
          revision: 2,
          attempts: 0,
          createdAt: i,
          updatedAt: i,
        } satisfies InboxCase,
        seen: eventRefs,
        history: [],
        feedback: [],
        intents: [],
        review: false,
      };
    });
    writeFileSync(file, JSON.stringify(history), { mode: 0o600 });
  }
  const store = createInboxCaseStore({
    file,
    visible: () => true,
    settingsRevision: () => 1,
    canRedirect: () => false,
  });
  const inbox = new InboxEvents();
  const owner = {};
  const inboxOnlyUpdate = (ws: string, sid: string, pr: PrInfo) => {
    inbox.prs(ws, sid, [pr], owner);
  };
  const ingestPr = (pr: PrInfo) => {
    inbox.prs('w', 's1', [pr], owner);
    const event = inbox
      .current(new Set(['w']), inbox.highWater)
      .find(
        (e) =>
          e.kind === 'pr_attention' &&
          inbox.prBinding(e, owner)?.url === pr.url,
      )!;
    return store.ingest({
      workspaceId: 'w',
      event: { id: event.id, version: event.version },
      source: { repository: 'github.com/o/r', pr: pr.number },
      title: 'CI failing',
      summary: 'CI failing',
    }).case;
  };
  const app = express();
  app.use(express.json());
  registerInboxAgentCaseRoutes(app, {
    store,
    runtimeToken: 'test',
    strictGate: (_req, _res, next) => next(),
    ...(captureDecision ? { captureDecision } : {}),
    isExpectedHeadCurrent: (caseId, expectedHead) =>
      inboxExpectedHeadCurrent(
        store,
        { livePrAttention: () => inbox.livePrAttention() },
        caseId,
        expectedHead,
      ),
  });
  const server = await listenForInboxTest(app);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new DaemonClient({ baseUrl, token: 'test' });
  return { client, ingestPr, store, inboxOnlyUpdate };
}

it('rejects head-A cancel when head B arrives between list and decision (409)', async () => {
  const { client, ingestPr, store } = await setupHeadGuardedClient();
  await withClientDispose(client, async () => {
    const caseA = ingestPr(prForHead(HEAD_A));
    const page = await client.listInboxCases({
      correlationKey: caseA.correlationKey,
      limit: 100,
    });
    const listed = page.items.find((c) => c.id === caseA.id)!;
    expect(listed.revision).toBe(caseA.revision);

    const caseB = ingestPr(prForHead(HEAD_B));
    expect(caseB.id).toBe(caseA.id);
    expect(caseB.eventRefs.at(-1)).not.toEqual(caseA.eventRefs.at(-1));

    const error = await client
      .decideInboxCase(listed.id, cancelBody(listed.revision, HEAD_A))
      .then(() => undefined, asHttpError);
    expect(error?.status).toBe(409);
    expect(error?.body?.code).toBe('expected_head_mismatch');
    expect(store.get(caseA.id).case.state).not.toBe('cancelled');
  });
});

it('rejects head-A cancel when head B is already current at first list, but cancels head B on head-B action', async () => {
  const { client, ingestPr, store } = await setupHeadGuardedClient();
  await withClientDispose(client, async () => {
    ingestPr(prForHead(HEAD_A));
    const caseB = ingestPr(prForHead(HEAD_B));
    const page = await client.listInboxCases({
      correlationKey: caseB.correlationKey,
      limit: 100,
    });
    const listed = page.items.find((c) => c.id === caseB.id)!;

    await expect(
      client.decideInboxCase(listed.id, cancelBody(listed.revision, HEAD_A)),
    ).rejects.toMatchObject({ status: 409 });
    expect(store.get(caseB.id).case.state).not.toBe('cancelled');

    const cancelled = await client.decideInboxCase(
      listed.id,
      cancelBody(listed.revision, HEAD_B),
    );
    expect(cancelled.state).toBe('cancelled');
  });
});

it('separates expectedHead auto-cancel from manual and other expectedHead choices in learning', async () => {
  const captureDecision = vi.fn();
  const { client, ingestPr, store } = await setupHeadGuardedClient(
    0,
    captureDecision,
  );
  await withClientDispose(client, async () => {
    const propose = (pr: number) => {
      const c = ingestPr(prForHead(HEAD_A, pr));
      const an = store.analyze(c.id, c.revision);
      return store.propose(c.id, an.revision, FIX_CI_PLAN, [], 'assist');
    };
    const req = (
      c: { revision: number },
      choice: 'cancel' | 'reject' | 'defer',
      extra: Record<string, unknown> = {},
    ) =>
      ({ revision: c.revision, choice, ...extra }) as Parameters<
        DaemonClient['decideInboxCase']
      >[1];
    const auto = propose(7);
    expect(
      (
        await client.decideInboxCase(
          auto.id,
          req(auto, 'cancel', { expectedHead: HEAD_A }),
        )
      ).state,
    ).toBe('cancelled');
    expect(store.journal(auto.id).feedback).toEqual([]);
    expect(captureDecision).not.toHaveBeenCalled();
    const manual = propose(8);
    expect(
      (await client.decideInboxCase(manual.id, req(manual, 'cancel'))).state,
    ).toBe('cancelled');
    expect(store.journal(manual.id).feedback).toEqual([
      expect.objectContaining({ feedback: 'cancel' }),
    ]);
    expect(captureDecision).toHaveBeenCalledTimes(1);
    for (const [i, choice] of (['reject', 'defer'] as const).entries()) {
      const c = propose(9 + i);
      expect(
        (
          await client.decideInboxCase(
            c.id,
            req(c, choice, {
              decisionId: c.decision!.id,
              expectedHead: HEAD_A,
            }),
          )
        ).state,
      ).not.toBe('cancelled');
      expect(store.journal(c.id).feedback.length).toBeGreaterThan(0);
    }
    expect(captureDecision).toHaveBeenCalledTimes(3);
  });
});

it('refuses auto-cancel (expectedHead) on manual holds and non-attention events but allows explicit cancel, and tolerates version bumps on same head', async () => {
  const { client, ingestPr, store, inboxOnlyUpdate } =
    await setupHeadGuardedClient();
  try {
    // Manual hold case for PR 7: auto-cancel with expectedHead must be refused, explicit cancel works.
    const c = ingestPr(prForHead(HEAD_A));
    const held = store.hold(
      c.id,
      c.revision,
      'pr_closed_before_verification',
      true,
    );
    const holdError = await client
      .decideInboxCase(held.id, cancelBody(held.revision, HEAD_A))
      .then(() => undefined, asHttpError);
    expect(holdError?.status).toBe(409);
    expect(holdError?.body?.code).toBe('auto_cancel_not_allowed');
    expect(store.get(held.id).case.state).toBe('awaiting_user');

    // Event version advances on the SAME head A without case ingest yet: the
    // head-guard defers (retryable) until ingest refreshes the case ref, then
    // the same-head cancel succeeds rather than permanently mismatching.
    const sameHeadPr = prForHead(HEAD_A, 8);
    sameHeadPr.activity!.failingChecksTotal = 3;
    const c8 = ingestPr(sameHeadPr);
    const bumped = {
      ...sameHeadPr,
      activity: { ...sameHeadPr.activity!, failingChecksTotal: 2 },
    };
    inboxOnlyUpdate('w', 's1', bumped);
    const deferred = await client
      .decideInboxCase(c8.id, cancelBody(c8.revision, HEAD_A))
      .then(() => undefined, asHttpError);
    expect(deferred?.status).toBe(409);
    expect(deferred?.body?.code).toBe('expected_head_unavailable');
    const refreshed = ingestPr(bumped);
    expect(refreshed.id).toBe(c8.id);
    const stillValid = await client.decideInboxCase(
      refreshed.id,
      cancelBody(refreshed.revision, HEAD_A),
    );
    expect(stillValid.state).toBe('cancelled');

    const cancelledExplicit = await client.decideInboxCase(held.id, {
      revision: store.get(held.id).case.revision,
      choice: 'cancel',
    });
    expect(cancelledExplicit.state).toBe('cancelled');
  } finally {
    client.dispose();
  }
});

it('correlationKey list filter isolates a target PR from 1,000+ historical cases and pages by cursor', async () => {
  const { client, ingestPr, store } = await setupHeadGuardedClient(1001);
  await withClientDispose(client, async () => {
    expect(store.list({ limit: 1000 }).nextCursor).toBeDefined();
    // Several historical terminal versions for the target PR too, to test cursor paging.
    const targetPrNum = 99999;
    let target: InboxCase | undefined;
    for (let round = 0; round < 3; round++) {
      const p = prForHead(HEAD_A, targetPrNum);
      p.activity = {
        ...p.activity!,
        failingChecks: [`unit-${round}`],
      };
      const c = ingestPr(p);
      if (round < 2) {
        store.decide(c.id, { revision: c.revision, choice: 'cancel' });
      } else {
        const analysis = store.analyze(c.id, c.revision);
        target = store.propose(
          c.id,
          analysis.revision,
          {
            settingsRevision: 1,
            action: 'resume_session',
            targetSessionId: 's1',
            reason: 'ci',
            expectedOutcome: 'done',
          },
          [],
          'assist',
        );
      }
    }

    const firstPage = await client.listInboxCases({
      correlationKey: target!.correlationKey,
      limit: 100,
    });
    expect(firstPage.items).toHaveLength(3);
    expect(
      firstPage.items.every((c) => c.correlationKey === target!.correlationKey),
    ).toBe(true);
    expect(firstPage.items.some((c) => c.id === target!.id)).toBe(true);

    // Cursor paging with small page size must follow matching results and exclude other PRs.
    const allTargetIds: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listInboxCases({
        correlationKey: target!.correlationKey,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        expect(item.correlationKey).toBe(target!.correlationKey);
        allTargetIds.push(item.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    expect(allTargetIds).toHaveLength(3);
    expect(new Set(allTargetIds).has(target!.id)).toBe(true);
  });
});

it('ignores other sessions stale or headless pr_attention rows sharing the correlationKey', async () => {
  const { client, ingestPr, store, inboxOnlyUpdate } =
    await setupHeadGuardedClient();
  await withClientDispose(client, async () => {
    const c = ingestPr(prForHead(HEAD_A));
    inboxOnlyUpdate('w', 's2', prForHead(HEAD_B));
    inboxOnlyUpdate('w', 's3', {
      ...prForHead(HEAD_A),
      activity: { ...prForHead(HEAD_A).activity!, headSha: undefined },
    });
    const cancelled = await client.decideInboxCase(
      c.id,
      cancelBody(c.revision, HEAD_A),
    );
    expect(cancelled.state).toBe('cancelled');
    expect(store.get(c.id).case.state).toBe('cancelled');
  });
});

it('does not cancel a stale head-A case by a head-B action before ingest catches up', async () => {
  const { client, ingestPr, store, inboxOnlyUpdate } =
    await setupHeadGuardedClient();
  await withClientDispose(client, async () => {
    const caseA = ingestPr(prForHead(HEAD_A));
    inboxOnlyUpdate('w', 's1', prForHead(HEAD_B));
    const error = await client
      .decideInboxCase(caseA.id, cancelBody(caseA.revision, HEAD_B))
      .then(() => undefined, asHttpError);
    expect(error?.status).toBe(409);
    expect(error?.body?.code).toBe('expected_head_unavailable');
    expect(store.get(caseA.id).case.state).toBe('pending');

    // Ingest updates the existing case in place rather than spawning a duplicate.
    const updated = ingestPr(prForHead(HEAD_B));
    expect(updated.id).toBe(caseA.id);
    const cancelled = await client.decideInboxCase(
      updated.id,
      cancelBody(updated.revision, HEAD_B),
    );
    expect(cancelled.state).toBe('cancelled');
  });
});
