/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createInboxCaseStore,
  type InboxCaseStore,
  type InboxDecision,
} from './case-store.js';

let dir: string;
let file: string;
let store: InboxCaseStore;
let settings: number;
let visible: boolean;
function open() {
  return createInboxCaseStore({
    file,
    visible: () => visible,
    settingsRevision: () => settings,
    canRedirect: () => true,
  });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's3-'));
  file = join(dir, 'cases.json');
  settings = 1;
  visible = true;
  store = open();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
const signal = {
  workspaceId: 'w',
  source: { repository: 'GitHub.com/Org/Repo', pr: 7 },
  event: { id: 'ci', version: '1' },
  title: 'PR',
  summary: 'failed',
};
const changed = { ...signal, event: { id: 'ci', version: '2' } };
const receipt = { id: 'ack', sessionId: 's', turnId: 't' };
function propose(
  action: InboxDecision['action'] = 'resume_session',
  mode: 'assist' | 'automatic' = 'assist',
) {
  const c = store.ingest(signal).case;
  const analysis = store.analyze(c.id, c.revision);
  const proposed = store.propose(
    c.id,
    analysis.revision,
    {
      action,
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
      ...(['resume_session', 'archive_session'].includes(action)
        ? { targetSessionId: 's' }
        : {}),
    },
    ['p'],
    mode,
  );
  return {
    id: c.id,
    revision: proposed.revision,
    decisionId: proposed.decision!.id,
  };
}
function dispatch(action: InboxDecision['action'] = 'resume_session') {
  const p = propose(action, 'automatic');
  const { key, fresh } = store.reserve(p.id, p.revision, p.decisionId);
  expect(fresh).toBe(true);
  return { ...p, key };
}
it('reads unambiguous legacy decisions without guessing across versions', () => {
  const p = propose();
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  delete rows[0].proposals;
  writeFileSync(file, JSON.stringify(rows));
  store = open();
  expect(store.trace('w', signal.event)).toMatchObject([
    { caseId: p.id, decisions: [{ id: p.decisionId }] },
  ]);
  expect(store.trace('other', signal.event)).toEqual([]);
  store.decide(p.id, { choice: 'retry', revision: p.revision });
  expect(open().trace('w', signal.event)[0]?.history.at(-1)).toMatchObject({
    reason: 'retry',
    decisionId: p.decisionId,
  });
  store.ingest(changed);
  expect(open().trace('w', changed.event)).toMatchObject([{ decisions: [] }]);
  visible = false;
  expect(store.trace('w', signal.event)).toEqual([]);
});

it('keeps unambiguous legacy decisions through reference recovery until a new version appears', () => {
  const p = propose();
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  delete rows[0].proposals;
  writeFileSync(file, JSON.stringify(rows));
  store = open();
  store.recoverRef('ci', '1', '2');
  store.recoverRef('ci', '2', '3');
  const third = { id: 'ci', version: '3' };
  for (const event of [signal.event, changed.event, third]) {
    expect(open().trace('w', event)).toMatchObject([
      {
        caseId: p.id,
        decisions: [
          {
            id: p.decisionId,
            action: 'resume_session',
            targetSessionId: 's',
          },
        ],
      },
    ]);
  }
  const [recovered] = JSON.parse(readFileSync(file, 'utf8'));
  expect(recovered.legacyRefs).toEqual([signal.event, changed.event, third]);
  const fourth = { ...signal, event: { id: 'ci', version: '4' } };
  store.ingest(fourth);
  for (const event of [signal.event, changed.event, third, fourth.event]) {
    expect(open().trace('w', event)[0]?.decisions).toEqual([]);
  }
});

it('keeps a mixed legacy decision exact after recovery and a later proposal', () => {
  const p1 = propose('resume_session', 'automatic');
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  delete rows[0].proposals;
  writeFileSync(file, JSON.stringify(rows));
  store = open();
  store.recoverRef('ci', '1', '2');
  const retried = store.decide(p1.id, {
    revision: p1.revision,
    choice: 'retry',
  });
  const p2 = store.propose(
    p1.id,
    store.analyze(p1.id, retried.revision).revision,
    {
      action: 'resume_session',
      targetSessionId: 's2',
      settingsRevision: 1,
      reason: 'fix2',
      expectedOutcome: 'green',
    },
    ['p'],
    'automatic',
  );
  const d2 = p2.decision!.id;
  const assertExact = () => {
    const first = open().trace('w', signal.event);
    expect(first).toHaveLength(1);
    expect(first[0]?.decisions.map((d) => d.id)).toEqual([p1.decisionId]);
    expect(first[0]?.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: 'ready',
          reason: 'automatic',
          decisionId: p1.decisionId,
        }),
        expect.objectContaining({
          state: 'pending',
          reason: 'retry',
          decisionId: p1.decisionId,
        }),
      ]),
    );
    expect(first[0]?.executions).toEqual([]);
    const second = open().trace('w', changed.event)[0]?.decisions ?? [];
    expect(second.map((d) => d.id).sort()).toEqual([p1.decisionId, d2].sort());
    expect(second).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: d2,
          action: 'resume_session',
          targetSessionId: 's2',
        }),
      ]),
    );
  };
  assertExact();
  const [row] = JSON.parse(readFileSync(file, 'utf8'));
  expect(row.legacyRefs).toEqual([signal.event, changed.event]);
  expect(row.proposals).toEqual([
    {
      id: d2,
      action: 'resume_session',
      targetSessionId: 's2',
      eventRefs: [changed.event],
    },
  ]);
});

it('keeps recovered proposal snapshots exact after a later proposal and a third version', () => {
  const p1 = propose('resume_session', 'automatic');
  store.recoverRef('ci', '1', '2');
  const retried = store.decide(p1.id, {
    revision: p1.revision,
    choice: 'retry',
  });
  const analysis = store.analyze(p1.id, retried.revision);
  const p2 = store.propose(
    p1.id,
    analysis.revision,
    {
      action: 'resume_session',
      targetSessionId: 's2',
      settingsRevision: 1,
      reason: 'fix2',
      expectedOutcome: 'green',
    },
    ['p'],
    'automatic',
  );
  const d2 = p2.decision!.id;
  const { key } = store.reserve(p1.id, p2.revision, d2);
  store.acknowledge(p1.id, key, {
    id: 'ack2',
    sessionId: 's2',
    turnId: 't2',
  });
  const assertExact = () => {
    expect(open().trace('w', signal.event)).toEqual([
      {
        caseId: p1.id,
        decisions: [
          {
            id: p1.decisionId,
            action: 'resume_session',
            targetSessionId: 's',
          },
        ],
        history: expect.arrayContaining([
          expect.objectContaining({
            state: 'ready',
            reason: 'automatic',
            decisionId: p1.decisionId,
          }),
          expect.objectContaining({
            state: 'pending',
            reason: 'retry',
            decisionId: p1.decisionId,
          }),
        ]),
        executions: [],
      },
    ]);
    expect(open().trace('w', changed.event)[0]?.decisions).toEqual([
      {
        id: p1.decisionId,
        action: 'resume_session',
        targetSessionId: 's',
      },
      { id: d2, action: 'resume_session', targetSessionId: 's2' },
    ]);
  };
  assertExact();
  const [row] = JSON.parse(readFileSync(file, 'utf8'));
  expect(row.legacyRefs).toEqual([signal.event, changed.event]);
  expect(row.proposals).toMatchObject([
    { id: p1.decisionId, eventRefs: [signal.event, changed.event] },
    { id: d2, eventRefs: [changed.event] },
  ]);
  store.ingest({ ...signal, event: { id: 'ci', version: '3' } });
  assertExact();
});

it('records the retried decision id in automatic retry history after reopen', () => {
  const p = propose('resume_session', 'automatic');
  settings = 2;
  const reopened = open();
  const ready = reopened.get(p.id).case;
  expect(ready.state).toBe('ready');
  reopened.retry(p.id, ready.revision);
  expect(reopened.trace('w', signal.event)[0]?.history.at(-1)).toMatchObject({
    state: 'pending',
    reason: 'retry',
    decisionId: p.decisionId,
  });
});

it('carries proposal event refs through same-event reference recovery', () => {
  const p = propose();
  store.recoverRef('ci', '1', '2');
  for (const event of [signal.event, changed.event]) {
    expect(open().trace('w', event)).toMatchObject([
      {
        caseId: p.id,
        decisions: [
          {
            id: p.decisionId,
            action: 'resume_session',
            targetSessionId: 's',
          },
        ],
      },
    ]);
  }
  const [row] = JSON.parse(readFileSync(file, 'utf8'));
  expect(row.case.eventRefs).toEqual([changed.event]);
  expect(row.proposals[0].eventRefs).toEqual([signal.event, changed.event]);
});

const ciPlan = (targetSessionId: string) => ({
  action: 'dispatch_playbook' as const,
  playbookId: 'fix_ci',
  targetSessionId,
  settingsRevision: 1,
  reason: 'ci',
  expectedOutcome: 'green',
});

const mkSig = (id: string, version: string, repo: string, pr: number) => ({
  ...signal,
  event: { id, version },
  source: { repository: repo, pr },
});

it('orders recent cases by latest update for bounded context scans', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_767_225_600_000);
  const older = store.ingest({ ...signal, workspaceId: 'w2' }).case;
  vi.setSystemTime(1_767_225_602_000);
  const newest = store.ingest({ ...signal, workspaceId: 'w' }).case;
  vi.setSystemTime(1_767_225_601_000);
  const middle = store.ingest(
    mkSig('ci-8', '1', 'github.com/org/repo', 8),
  ).case;
  const ids = (options = {}) =>
    store.list({ order: 'recent', ...options }).items.map((c) => c.id);
  expect(ids()).toEqual([newest.id, middle.id, older.id]);
  expect(ids({ workspaceId: 'w' })).toEqual([newest.id, middle.id]);
  const page = store.list({ order: 'recent', limit: 1 });
  expect(ids({ cursor: page.nextCursor, limit: 1 })).toEqual([middle.id]);
});
it('rekeys open case refs and seen versions without bumping the case revision', () => {
  const c = store.ingest(signal).case;
  expect(c.eventRefs).toEqual([signal.event]);
  store.recoverRef('ci', '1', '2');
  const updated = store.get(c.id).case;
  expect(updated.eventRefs).toEqual([{ id: 'ci', version: '2' }]);
  expect(updated.revision).toBe(c.revision);
  const duplicate = store.ingest(changed);
  expect(duplicate).toMatchObject({ accepted: false, case: { id: c.id } });
});

it('coalesces signals, not repositories or workspaces, retaining only live versions', () => {
  const c = store.ingest(signal).case;
  const review = { id: 'review', version: '1' };
  expect(
    store.ingest({
      ...signal,
      source: { repository: 'github.com/org/repo', pr: 7 },
      event: review,
    }).case.id,
  ).toBe(c.id);
  expect(store.ingest(changed).case.eventRefs).toEqual([review, changed.event]);
  expect(
    store.ingest({
      ...signal,
      source: { repository: 'github.com/org/other', pr: 7 },
      event: { id: 'other', version: '1' },
    }).case.id,
  ).not.toBe(c.id);
  expect(store.ingest({ ...signal, workspaceId: 'w2' }).case.id).not.toBe(c.id);
  expect(() =>
    store.ingest({
      ...signal,
      source: { repository: 'github.com/org/other', pr: 7 },
    }),
  ).toThrow();
  store = open();
  for (let i = 0; i < 1000; i++)
    expect(store.ingest(signal).accepted).toBe(false);
  expect(store.get(c.id).case.revision).toBe(3);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
it('separates session turns and recovers interrupted analysis', () => {
  const a = store.ingest({
    ...signal,
    source: { sessionId: 's', turnId: '1' },
  }).case;
  const b = store.ingest({
    ...changed,
    source: { sessionId: 's', turnId: '2' },
  }).case;
  expect(a.id).not.toBe(b.id);
  store.analyze(a.id, a.revision);
  expect(open().get(a.id).case.state).toBe('pending');
});
it('binds acceptance to both revisions and invalidates ready on evidence changes', () => {
  const p = propose();
  const accept = () => store.decide(p.id, { ...pick(p), choice: 'accept' });
  settings++;
  expect(accept).toThrow();
  settings--;
  const ready = accept();
  expect(accept).toThrow();
  expect(() => store.reserve(p.id, p.revision, p.decisionId)).toThrow();
  const reserve = () => store.reserve(p.id, ready.revision, p.decisionId);
  settings++;
  expect(reserve).toThrow();
  settings--;
  expect(store.ingest(changed).case.decision).toBeUndefined();
  expect(reserve).toThrow();
});
function pick({
  revision,
  decisionId,
}: {
  revision: number;
  decisionId: string;
}) {
  return { revision, decisionId };
}
it('rejects stale approvals but allows replanning or cancelling after settings change', () => {
  const p = propose();
  settings++;
  expect(() => store.decide(p.id, { ...pick(p), choice: 'accept' })).toThrow(
    '409',
  );
  const retried = store.decide(p.id, { revision: p.revision, choice: 'retry' });
  expect(retried).toMatchObject({ state: 'pending' });
  expect(retried.decision).toBeUndefined();
  expect(store.journal(p.id).feedback.at(-1)).toMatchObject({
    feedback: 'retry',
    outcome: 'pending',
  });
});
it('allows cancelling a stale proposal by revision without a decision id', () => {
  const p = propose();
  settings++;
  expect(
    store.decide(p.id, { revision: p.revision, choice: 'cancel' }).state,
  ).toBe('cancelled');
});
it('recovers held cases without a decision through retry or cancel', () => {
  const c = store.ingest(signal).case;
  const analysis = store.analyze(c.id, c.revision);
  const held = store.hold(c.id, analysis.revision, 'planning_unavailable');
  expect(held.decision).toBeUndefined();
  const retried = store.decide(c.id, {
    revision: held.revision,
    choice: 'retry',
  });
  expect(retried.state).toBe('pending');
});
it('allows cancelling a held case that has no decision', () => {
  const c = store.ingest(signal).case;
  const analysis = store.analyze(c.id, c.revision);
  const held = store.hold(c.id, analysis.revision, 'planning_unavailable');
  expect(
    store.decide(c.id, { revision: held.revision, choice: 'cancel' }).state,
  ).toBe('cancelled');
});
it('allows retrying a verified dispatch failure through the decision route', () => {
  const c = store.ingest(signal).case;
  const analysis = store.analyze(c.id, c.revision);
  const proposed = store.propose(
    c.id,
    analysis.revision,
    {
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
      targetSessionId: 's',
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
    },
    ['p'],
    'automatic',
  );
  const { key } = store.reserve(
    c.id,
    proposed.revision,
    proposed.decision!.id,
    's',
  );
  const failed = store.recordFailure(c.id, key, {
    id: 'failed-result',
    sessionId: 's',
    terminal: 'error',
  });
  expect(failed.state).toBe('awaiting_user');
  expect(store.journal(c.id).intents.at(-1)?.failure).toBeDefined();
  const retried = store.decide(c.id, {
    revision: failed.revision,
    choice: 'retry',
  });
  expect(retried.state).toBe('pending');
  expect(retried.decision).toBeUndefined();
});

it('rejects cancel and retry with a foreign decision id including when no decision exists', () => {
  const p = propose();
  expect(() =>
    store.decide(p.id, {
      revision: p.revision,
      decisionId: 'foreign',
      choice: 'cancel',
    }),
  ).toThrow('409');
  const c = store.ingest({
    ...signal,
    event: { id: 'held', version: '1' },
    source: { ...signal.source, pr: 8 },
  }).case;
  const analysis = store.analyze(c.id, c.revision);
  const held = store.hold(c.id, analysis.revision, 'planning_unavailable');
  for (const choice of ['cancel', 'retry'] as const) {
    expect(() =>
      store.decide(c.id, {
        revision: held.revision,
        decisionId: 'foreign',
        choice,
      }),
    ).toThrow('409');
  }
});
it('allows cancelling pending and analyzing cases and blocks stale proposals', () => {
  const pending = store.ingest(signal).case;
  expect(
    store.decide(pending.id, { revision: pending.revision, choice: 'cancel' })
      .state,
  ).toBe('cancelled');
  expect([...store.scheduling()]).toEqual([]);

  const c = store.ingest({
    ...signal,
    event: { id: 'an', version: '1' },
    source: { ...signal.source, pr: 9 },
  }).case;
  const analyzing = store.analyze(c.id, c.revision);
  expect(
    store.decide(c.id, { revision: analyzing.revision, choice: 'cancel' })
      .state,
  ).toBe('cancelled');
  expect(() =>
    store.propose(
      c.id,
      analyzing.revision,
      {
        action: 'complete_case',
        settingsRevision: 1,
        reason: 'done',
        expectedOutcome: 'done',
      },
      ['p'],
      'automatic',
    ),
  ).toThrow('409');
});
it('keeps retry blocked while delivery is unconfirmed', () => {
  const p = dispatch();
  store = open();
  const uncertain = store.get(p.id).case;
  expect(uncertain.state).toBe('awaiting_user');
  expect(() =>
    store.decide(p.id, { revision: uncertain.revision, choice: 'retry' }),
  ).toThrow('409');
});
it('does not publish failed writes or replace corrupt state', () => {
  const p = propose('resume_session', 'automatic');
  renameSync(file, file + '.saved');
  mkdirSync(file);
  expect(() => store.reserve(p.id, p.revision, p.decisionId)).toThrow();
  expect(store.get(p.id).case.state).toBe('ready');
  expect(store.journal(p.id).intents).toEqual([]);
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  expect(open().get(p.id).case.state).toBe('ready');
  writeFileSync(file, '{');
  expect(open).toThrow();
});
it('recovers orphaned analysis and dispatch after temporary loss of visibility without reopening', () => {
  const c = store.ingest(signal).case;
  store.analyze(c.id, c.revision);
  store.recoverInterrupted(c.id);
  expect(store.get(c.id).case.state).toBe('pending');
  const p = dispatch();
  store.recoverInterrupted(p.id);
  expect(store.get(p.id).case.state).toBe('awaiting_user');
  expect([...store.reconciling()].map((row) => row.id)).toEqual([p.id]);
  expect(store.journal(p.id).intents[0]?.key).toBe(p.key);
});

it('quarantines uncertain delivery, reconciles once and requires current verification', () => {
  const p = dispatch();
  store = open();
  const uncertain = store.get(p.id).case;
  expect(uncertain.state).toBe('awaiting_user');
  expect(() => store.retry(p.id, uncertain.revision)).toThrow();
  expect(store.reserve(p.id, p.revision, p.decisionId)).toEqual({
    fresh: false,
    key: p.key,
  });
  store.ingest(changed);
  expect(store.journal(p.id).review).toBe(true);
  expect(() =>
    store.acknowledge(p.id, p.key, { ...receipt, sessionId: 'wrong' }),
  ).toThrow();
  const running = store.acknowledge(p.id, p.key, receipt);
  store = open();
  expect(store.acknowledge(p.id, p.key, receipt)).toEqual(running);
  expect(running.state).toBe('running');
  expect(() => store.finish(p.id, running.revision, 'completed')).toThrow();
  const verifying = store.verify(p.id, running.revision);
  store.ingest({ ...changed, event: { id: 'ci', version: '3' } });
  expect(() => store.finish(p.id, verifying.revision, 'completed')).toThrow();
});
it('suppresses terminal versions after restart but accepts new work', () => {
  const p = dispatch();
  const running = store.acknowledge(p.id, p.key, receipt);
  const verifying = store.verify(p.id, running.revision);
  store.finish(p.id, verifying.revision, 'completed');
  store = open();
  expect(store.ingest(signal)).toMatchObject({
    accepted: false,
    case: { state: 'completed' },
  });
  expect(store.ingest(changed).case.id).not.toBe(p.id);
  expect(store.journal(p.id).feedback.at(-1)).toMatchObject({
    decisionId: p.decisionId,
    outcome: 'completed',
  });
});
it('records a confirmed archive undo once without reopening terminal work', () => {
  const p = dispatch('archive_session');
  const running = store.acknowledge(p.id, p.key, {
    id: 'proof',
    sessionId: 's',
  });
  const verifying = store.verify(p.id, running.revision);
  const done = store.finish(p.id, verifying.revision, 'completed');
  const updated = store.recordUndo(p.id, done.revision, p.decisionId);
  expect(updated.state).toBe('completed');
  expect(() => store.recordUndo(p.id, updated.revision, p.decisionId)).toThrow(
    '409',
  );
  expect(open().journal(p.id).feedback.at(-1)).toMatchObject({
    feedback: 'undo',
    outcome: 'restored',
  });
});
it('keeps cancellation terminal even if receipt arrives late', () => {
  const p = dispatch();
  store.decide(p.id, {
    choice: 'cancel',
    decisionId: p.decisionId,
    revision: store.get(p.id).case.revision,
  });
  expect(store.acknowledge(p.id, p.key, receipt).state).toBe('cancelled');
  expect(open().ingest(signal).accepted).toBe(false);
});
it('routes agent-produced turns to their original case across restarts', () => {
  const p = dispatch();
  store.ingest(changed);
  expect(store.journal(p.id).review).toBe(true);
  store.acknowledge(p.id, p.key, receipt);
  store = open();
  const turn = {
    ...signal,
    event: { id: 'turn', version: 'v' },
    source: { sessionId: 's', turnId: 't' },
  };
  const result = store.ingest(turn);
  expect(result.case).toMatchObject({
    id: p.id,
    state: 'running',
    attempts: 1,
  });
  expect(store.list().items).toHaveLength(1);
  expect(store.ingest({ ...turn, workspaceId: 'other' }).case.id).not.toBe(
    p.id,
  );
});
it('does not reserve local actions and consumes a current completion', () => {
  const p = propose('complete_case', 'automatic');
  expect(() => store.reserve(p.id, p.revision, p.decisionId)).toThrow();
  expect(store.finish(p.id, p.revision, 'completed').state).toBe('completed');
});
it('requires a separate plan after creation', () => {
  const p = dispatch('create_session');
  expect(
    store.acknowledge(p.id, p.key, { id: 'created', sessionId: 'new' }),
  ).toMatchObject({ state: 'pending', sessionId: 'new' });
  store = open();
  expect(store.reserve(p.id, p.revision, p.decisionId).fresh).toBe(false);
  expect(() => propose('create_session', 'automatic')).toThrow('409');
});
it('cancels human-review and pending cases without a decision', () => {
  const human = store.ingest(
    {
      ...signal,
      event: { id: 'permission', version: '1' },
      source: { sessionId: 's', turnId: '1' },
    },
    true,
  ).case;
  expect(human).toMatchObject({ state: 'awaiting_user' });
  expect(human.decision).toBeUndefined();
  expect(
    store.decide(human.id, {
      revision: human.revision,
      choice: 'cancel',
    }).state,
  ).toBe('cancelled');
  const other = store.ingest(
    {
      ...signal,
      event: { id: 'question', version: '1' },
      source: { sessionId: 's', turnId: '2' },
    },
    true,
  ).case;
  expect(() =>
    store.decide(other.id, { revision: other.revision + 1, choice: 'cancel' }),
  ).toThrow('409');
  const pending = store.ingest(
    mkSig('other', '1', 'github.com/org/other', 7),
  ).case;
  expect(pending.state).toBe('pending');
  expect(
    store.decide(pending.id, {
      revision: pending.revision,
      choice: 'cancel',
    }).state,
  ).toBe('cancelled');
});

it('rejects retry for human-review notifications and keeps their state', () => {
  const human = store.ingest(
    {
      ...signal,
      event: { id: 'permission', version: '1' },
      source: { sessionId: 's', turnId: '1' },
    },
    true,
  ).case;
  expect(() =>
    store.decide(human.id, { revision: human.revision, choice: 'retry' }),
  ).toThrow('409');
  expect(store.get(human.id).case).toMatchObject({
    state: 'awaiting_user',
    revision: human.revision,
  });
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  const row = legacy.find(
    (entry: { case: { id: string } }) => entry.case.id === human.id,
  );
  delete row.manual;
  writeFileSync(file, JSON.stringify(legacy));
  store = open();
  expect(() =>
    store.decide(human.id, { revision: human.revision, choice: 'retry' }),
  ).toThrow('409');
  const ready = store.ingest(
    mkSig('ready', '1', 'github.com/org/other', 8),
    'pr_ready_to_merge',
  ).case;
  expect(ready).toMatchObject({ state: 'awaiting_user' });
  expect(() =>
    store.decide(ready.id, { revision: ready.revision, choice: 'retry' }),
  ).toThrow('409');
  expect(store.get(ready.id).case.state).toBe('awaiting_user');
});

it.each([
  ['reject', 'awaiting_user'],
  ['defer', 'deferred'],
] as const)(
  'allows %s from a stale settings revision without approving',
  (choice, state) => {
    const p = propose('resume_session', 'assist');
    settings++;
    expect(() => store.decide(p.id, { ...pick(p), choice: 'accept' })).toThrow(
      '409',
    );
    expect(store.decide(p.id, { ...pick(p), choice }).state).toBe(state);
  },
);

it('cancels a deferred stale proposal without approving', () => {
  const p = propose('resume_session', 'assist');
  settings++;
  const deferred = store.decide(p.id, { ...pick(p), choice: 'defer' });
  expect(
    store.decide(p.id, {
      revision: deferred.revision,
      decisionId: p.decisionId,
      choice: 'cancel',
    }).state,
  ).toBe('cancelled');
});

it('redirects a stale proposal to replanning without approving', () => {
  const p = propose('resume_session', 'assist');
  settings++;
  const redirected = store.decide(p.id, {
    ...pick(p),
    choice: 'redirect',
    sessionId: 's',
  });
  expect(redirected).toMatchObject({ state: 'pending', sessionId: 's' });
  expect(redirected.decision).toBeUndefined();
});

it('rejects ingest for an invisible workspace without creating a row', () => {
  visible = false;
  expect(() => store.ingest(signal)).toThrow('403');
  visible = true;
  expect(store.list().items).toEqual([]);
});
it('holds ambiguous turns for a reserved create_session target', () => {
  const p = propose('create_session', 'automatic');
  const { key, fresh } = store.reserve(
    p.id,
    p.revision,
    p.decisionId,
    'new-session',
  );
  expect(fresh).toBe(true);
  expect(() =>
    store.ingest({
      ...signal,
      event: { id: 'turn', version: 'v' },
      source: { sessionId: 'new-session', turnId: '1' },
    }),
  ).toThrow('409');
  expect(store.list().items).toHaveLength(1);
  store.acknowledge(p.id, key, { id: 'ack', sessionId: 'new-session' });
});
it('does not schedule cancelled cases that still have an unresolved intent', () => {
  const p = dispatch();
  store = open();
  const uncertain = store.get(p.id).case;
  const cancelled = store.decide(p.id, {
    revision: uncertain.revision,
    choice: 'cancel',
  });
  expect(cancelled.state).toBe('cancelled');
  expect([...store.scheduling()]).toEqual([]);
});
it('holds ambiguous turns until the interrupted dispatch is reconciled', () => {
  const p = dispatch();
  const turn = {
    ...signal,
    event: { id: 'turn', version: 'v' },
    source: { sessionId: 's', turnId: 't' },
  };
  expect(store.uncertain(p.id, p.key).state).toBe('awaiting_user');
  store = open();
  expect(() => store.ingest(turn)).toThrow('409');
  expect(() =>
    store.acknowledge(p.id, p.key, { id: 'ack', sessionId: 's' }),
  ).toThrow('400');
  store.acknowledge(p.id, p.key, receipt);
  expect(store.ingest(turn).case.id).toBe(p.id);
  expect(store.list().items).toHaveLength(1);
});
it('batches startup recovery for multiple interrupted cases into one write', () => {
  const p1 = dispatch();
  const c2 = store.ingest({
    ...signal,
    source: { ...signal.source, pr: 8 },
    event: { id: 'ci-8', version: '1' },
  }).case;
  store.analyze(c2.id, c2.revision);
  const c3 = store.ingest({
    ...signal,
    source: { ...signal.source, pr: 9 },
    event: { id: 'ci-9', version: '1' },
  }).case;
  store.analyze(c3.id, c3.revision);

  const stringifySpy = vi.spyOn(JSON, 'stringify');
  try {
    store = open();
    expect(stringifySpy).toHaveBeenCalledTimes(1);
  } finally {
    stringifySpy.mockRestore();
  }
  expect(store.get(p1.id).case.state).toBe('awaiting_user');
  expect(store.get(c2.id).case.state).toBe('pending');
  expect(store.get(c3.id).case.state).toBe('pending');
  const reopened = open();
  expect(reopened.get(p1.id).case.state).toBe('awaiting_user');
  expect(reopened.get(c2.id).case.state).toBe('pending');
  expect(reopened.get(c3.id).case.state).toBe('pending');
});
it('names the blocked session and case on reserve -> cancel -> turn ingest and unblocks on notDelivered', () => {
  const c = store.ingest(signal).case;
  const a = store.analyze(c.id, c.revision);
  const proposed = store.propose(
    c.id,
    a.revision,
    {
      action: 'resume_session',
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
      targetSessionId: 'sess-blocked-42',
    },
    ['p'],
    'automatic',
  );
  const { key, fresh } = store.reserve(
    c.id,
    proposed.revision,
    proposed.decision!.id,
  );
  expect(fresh).toBe(true);
  const cancelled = store.decide(c.id, {
    revision: store.get(c.id).case.revision,
    choice: 'cancel',
  });
  expect(cancelled.state).toBe('cancelled');
  store = open();
  const turn = {
    ...signal,
    event: { id: 'turn', version: 'v' },
    source: { sessionId: 'sess-blocked-42', turnId: 't' },
  };
  let err: unknown;
  try {
    store.ingest(turn);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  expect(String(err)).toContain('409');
  expect(String(err)).toContain('sess-blocked-42');
  expect(String(err)).toContain(c.id);
  expect(store.notDelivered(c.id, key).state).toBe('cancelled');
  expect(store.ingest(turn).accepted).toBe(true);
});
it('snapshots the proposal dispatch context into the reserved intent', () => {
  const c = store.ingest(signal).case;
  const analysis = store.analyze(c.id, c.revision);
  const proposed = store.propose(
    c.id,
    analysis.revision,
    {
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
      targetSessionId: 's',
      settingsRevision: 1,
      reason: 'diagnose',
      expectedOutcome: 'reported',
    },
    ['policy-d1'],
    'automatic',
    { head: 'a'.repeat(40), threads: [], signals: ['failingCi'] },
  );
  store.reserve(c.id, proposed.revision, proposed.decision!.id, 's');
  expect(store.journal(c.id).intents.at(-1)).toMatchObject({
    signals: ['failingCi'],
    policyIds: ['policy-d1'],
    title: 'PR',
  });
});

it('checks visibility only for cases eligible for resolution', () => {
  const first = store.ingest(signal).case;
  store.decide(first.id, { revision: first.revision, choice: 'cancel' });
  const waiting = store.ingest(changed).case;
  const checkVisible = vi.fn(() => false);
  const reopened = createInboxCaseStore({
    file,
    visible: checkVisible,
    settingsRevision: () => settings,
    canRedirect: () => true,
  });
  const reason = 'pr_attention_resolved';
  reopened.resolveByEventRefs(new Map([['other', '1']]), reason);
  expect(checkVisible).not.toHaveBeenCalled();

  const resolved = new Map([[changed.event.id, changed.event.version]]);
  expect(reopened.resolveByEventRefs(resolved, reason)).toEqual([]);
  expect(checkVisible).toHaveBeenCalledExactlyOnceWith('w');
  checkVisible.mockReturnValue(true);
  expect(reopened.resolveByEventRefs(resolved, reason)).toMatchObject([
    { id: waiting.id, state: 'completed' },
  ]);
});

it('resolves waiting cases matching latest eventRef while preserving running, unresolved, newer, and hidden cases', () => {
  const waiting = store.ingest(signal).case;
  const analyzed = store.analyze(waiting.id, waiting.revision);
  const awaiting = store.propose(
    waiting.id,
    analyzed.revision,
    ciPlan('s'),
    [],
    'assist',
  );
  expect(awaiting.state).toBe('awaiting_user');

  // Case with an unresolved reserved intent must not be externally resolved.
  const activeSignal = mkSig('e-active', 'v-active', 'github.com/org/other', 9);
  const active = store.ingest(activeSignal).case;
  const activeA = store.analyze(active.id, active.revision);
  const activeReady = store.propose(
    active.id,
    activeA.revision,
    ciPlan('s2'),
    [],
    'automatic',
  );
  store.reserve(
    active.id,
    activeReady.revision,
    activeReady.decision!.id,
    's2',
  );

  // Case that is not in the resolved set must stay pending.
  const untouchedSignal = mkSig(
    'e-untouched',
    'v1',
    'github.com/org/untouched',
    12,
  );
  const untouched = store.ingest(untouchedSignal).case;

  // Multi-ref case only completes once EVERY referenced event id is resolved.
  const multiA = mkSig('e-multi-a', 'v1', 'github.com/org/multi', 13);
  const multiCase = store.ingest(multiA).case;
  const multiB = {
    ...multiA,
    event: { id: 'e-multi-b', version: 'v1' },
  };
  store.ingest(multiB);
  expect(store.get(multiCase.id).case.eventRefs).toHaveLength(2);

  const resolved = new Map<string, string>([
    [signal.event.id, signal.event.version],
    [activeSignal.event.id, activeSignal.event.version],
    ['e-multi-a', 'v-resolved-newer'],
  ]);
  expect(
    store
      .resolveByEventRefs(resolved, 'pr_attention_resolved')
      .map((c) => c.id),
  ).toEqual([waiting.id]);

  const settled = store.resolveByEventRefs(
    new Map([...resolved, ['e-multi-b', 'v2']]),
    'pr_attention_resolved',
  );
  expect(settled.map((item) => item.id)).toEqual([multiCase.id]);
  expect(settled[0]?.state).toBe('completed');
  expect(store.get(waiting.id).history.at(-1)).toMatchObject({
    state: 'completed',
    reason: 'pr_attention_resolved',
  });
  expect(store.journal(waiting.id).feedback).toEqual([]);
  expect(store.get(active.id).case.state).toBe('dispatching');
  expect(store.get(untouched.id).case.state).toBe('pending');

  // Re-persisted store preserves completed state and allows a new version to open fresh.
  store = open();
  expect(store.get(waiting.id).case.state).toBe('completed');
  const next = store.ingest({
    ...signal,
    event: { id: signal.event.id, version: 'v-next' },
  });
  expect(next.accepted).toBe(true);
  expect(next.case.id).not.toBe(waiting.id);
  expect(next.case.state).toBe('pending');
});

it('resolveByEventRefs preserves manual verification holds and manual human-review cases', () => {
  const held = store.ingest(
    mkSig('e-held', 'v-held', 'github.com/org/held', 21),
  ).case;
  store.hold(held.id, held.revision, 'pr_closed_before_verification', true);

  const human = store.ingest(
    mkSig('e-human', 'v-human', 'github.com/org/human', 22),
    true,
  ).case;
  expect(human.state).toBe('awaiting_user');

  const normal = store.ingest(
    mkSig('e-normal', 'v-normal', 'github.com/org/normal', 23),
  ).case;

  const map = new Map([
    ['e-held', 'v-held'],
    ['e-human', 'v-human'],
    ['e-normal', 'v-normal'],
  ]);
  const settled = store.resolveByEventRefs(map, 'pr_attention_resolved');
  expect(settled.map((c) => c.id)).toEqual([normal.id]);
  store = open();
  expect(store.resolveByEventRefs(map, 'pr_attention_resolved')).toEqual([]);
  expect(store.get(held.id).case.state).toBe('awaiting_user');
  expect(store.get(held.id).history.at(-1)?.reason).toBe(
    'pr_closed_before_verification',
  );
  expect(store.get(human.id).case.state).toBe('awaiting_user');
  expect(store.get(normal.id).case.state).toBe('completed');
});

it('canAutoCancel allows analyzing cases and resolveByEventRefs settles them when their event resolved', () => {
  const ing = store.ingest(
    mkSig('e-analyzing', 'v1', 'github.com/org/an', 31),
  ).case;
  const analyzing = store.analyze(ing.id, ing.revision);
  expect(analyzing.state).toBe('analyzing');
  expect(store.canAutoCancel(analyzing.id)).toBe(true);
  const settled = store.resolveByEventRefs(
    new Map([['e-analyzing', 'v-resolved']]),
    'pr_attention_resolved',
  );
  expect(settled.map((c) => c.id)).toEqual([analyzing.id]);
  expect(store.get(analyzing.id).case.state).toBe('completed');
});

it('resolveByEventRefs keeps a case open while a live pr_attention for the same correlationKey exists elsewhere', () => {
  const c = store.ingest({
    ...signal,
    event: { id: 'e-live-pr', version: 'v1' },
  }).case;
  const map = new Map([['e-live-pr', 'v1']]);
  const liveKeys = new Set([c.correlationKey]);
  expect(
    store.resolveByEventRefs(map, 'pr_attention_resolved', liveKeys),
  ).toEqual([]);
  expect(store.get(c.id).case.state).toBe('pending');
  const settled = store.resolveByEventRefs(
    map,
    'pr_attention_resolved',
    new Set(),
  );
  expect(settled.map((item) => item.id)).toEqual([c.id]);
});

it('shares the review hold between canAutoCancel and resolveByEventRefs and tracks open event ids', () => {
  const head = 'a'.repeat(40);
  writeFileSync(
    file,
    JSON.stringify([
      {
        failureReviewHead: head,
        case: {
          id: 'case-review-hold',
          correlationKey: JSON.stringify(['w', 'pr', 'github.com/org/repo', 7]),
          workspaceId: 'w',
          eventRefs: [{ id: 'ci', version: '1' }],
          policyIds: [],
          state: 'pending',
          title: 'PR',
          summary: 'failed',
          revision: 4,
          attempts: 1,
          createdAt: 1,
          updatedAt: 2,
        },
        seen: [{ id: 'ci', version: '1' }],
        history: [],
        feedback: [],
        intents: [
          {
            key: 'k1',
            decisionId: 'd1',
            action: 'dispatch_playbook',
            head,
            failure: { id: 'f1', sessionId: 's', terminal: 'error' },
          },
        ],
        review: true,
      },
    ]),
    { mode: 0o600 },
  );
  store = open();
  expect(store.canAutoCancel('case-review-hold')).toBe(false);
  expect(
    store.resolveByEventRefs(new Map([['ci', '1']]), 'pr_attention_resolved'),
  ).toEqual([]);
  expect(store.get('case-review-hold').case.state).toBe('pending');
  expect([...store.openEventIds()]).toEqual(['ci']);
  const held = store.hold('case-review-hold', 4, 'dispatch_failed');
  expect(held.state).toBe('awaiting_user');
  expect(store.journal('case-review-hold').review).toBe(false);
  expect(store.canAutoCancel('case-review-hold')).toBe(true);
  expect(store.openEventIds().size).toBe(1);
  const settled = store.resolveByEventRefs(
    new Map([['ci', '1']]),
    'pr_attention_resolved',
  );
  expect(settled.map((c) => c.id)).toEqual(['case-review-hold']);
  expect(store.openEventIds().size).toBe(0);
});

it('applies workspaceId, correlationKey and visibility before recent ordering and pagination', () => {
  const hiddenSet = new Set<string>();
  const listStore = createInboxCaseStore({
    file,
    visible: (ws) => !hiddenSet.has(ws),
    settingsRevision: () => 1,
    canRedirect: () => true,
  });
  let now = 1000;
  const add = (workspaceId: string, pr: number) =>
    listStore.ingest(
      {
        workspaceId,
        source: { repository: 'github.com/o/r', pr },
        event: { id: `ev-${workspaceId}-${pr}`, version: `${++now}` },
        title: `PR ${pr}`,
        summary: `PR ${pr}`,
      },
      false,
    ).case;

  const a1 = add('ws-a', 7);
  const a2 = add('ws-a', 9);
  const b1 = add('ws-b', 7);
  const hidden = add('hidden-ws', 11);
  hiddenSet.add('hidden-ws');

  const narrowed = listStore.list({
    workspaceId: 'ws-a',
    correlationKey: a1.correlationKey,
    order: 'recent',
    limit: 1,
  });
  expect(narrowed.items.map((c) => c.id)).toEqual([a1.id]);
  expect(narrowed.nextCursor).toBeUndefined();

  const first = listStore.list({
    workspaceId: 'ws-a',
    order: 'recent',
    limit: 1,
  });
  expect(first.items.map((c) => c.id)).toHaveLength(1);
  expect(first.nextCursor).toBeDefined();
  const second = listStore.list({
    workspaceId: 'ws-a',
    order: 'recent',
    limit: 1,
    cursor: first.nextCursor,
  });
  expect(second.items.map((c) => c.id)).toHaveLength(1);
  expect(second.nextCursor).toBeUndefined();
  const pagedIds = new Set([...first.items, ...second.items].map((c) => c.id));
  expect(pagedIds).toEqual(new Set([a1.id, a2.id]));
  for (const id of [b1.id, hidden.id]) {
    expect(pagedIds.has(id)).toBe(false);
  }
});
