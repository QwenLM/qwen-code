/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { startInbox } from './collector.js';
import { createInboxCaseStore } from './case-store.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import {
  createInboxEpisodeStore,
  inboxEpisodeUndoCorrelationKey,
  resolveInboxEpisodesFilePath,
} from './episode-store.js';
import type { InboxAgentExecutor, InboxAuditEntry } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

it('traces only visible decisions, sessions, executions and episodes for the exact numbered version', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const settings = {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    workspaceIds: ['a'],
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: false },
  };
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  const rt = {
    workspaceId: 'a',
    workspaceCwd: home,
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
  } as unknown as WorkspaceRegistry;
  const start = () => startInbox(registry, home, 0, async () => [], vi.fn());
  const collector = start();
  onTestFinished(() => collector.stop());
  collector.subscribe(vi.fn());
  function observe(headSha: string) {
    collector.observePrs(rt as unknown as WorkspaceRuntime, 'source', [
      {
        url: 'https://github.com/org/repo/pull/7',
        number: 7,
        state: 'open',
        activity: {
          observedAt: new Date().toISOString(),
          checks: 'failing',
          headSha,
        },
      },
    ]);
    const [event] = collector.current();
    expect(collector.durable()).toBe(true);
    return event!;
  }
  const first = observe('a');
  expect(first.eventNumber).toBe(1);
  const auditFilePath = join(home, 'audit');
  const store = createInboxCaseStore({
    file: `${auditFilePath}.cases`,
    visible: () => true,
    settingsRevision: () => 1,
    canRedirect: () => false,
  });
  const signal = {
    workspaceId: 'a',
    source: { repository: 'github.com/org/repo', pr: 7 },
    title: 'PR',
    summary: 'CI',
    event: { id: first.id, version: first.version },
  };
  const c = store.ingest(signal).case;
  const plan = store.propose(
    c.id,
    store.analyze(c.id, c.revision).revision,
    {
      action: 'resume_session',
      targetSessionId: 'target',
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
    },
    [],
    'automatic',
  );
  const decisionId = plan.decision!.id;
  const { key } = store.reserve(c.id, plan.revision, decisionId);
  store.acknowledge(c.id, key, {
    id: 'ack',
    sessionId: 'target',
    turnId: 'turn',
  });
  const second = observe('b');
  expect(second).toMatchObject({ id: first.id, eventNumber: 2 });
  expect(second.version).not.toBe(first.version);
  expect(collector.current()).toEqual([second]);
  expect(collector.lookup(1)).toEqual(first);
  store.ingest({
    ...signal,
    event: { id: second.id, version: second.version },
  });
  await collector.stop();
  const inbox = start();
  onTestFinished(() => inbox.stop());
  expect(inbox.restored).toBe(true);
  expect(inbox.current()).toEqual([second]);
  expect(inbox.lookup(1)).toEqual(first);
  const episodes = createInboxEpisodeStore({
    file: resolveInboxEpisodesFilePath(auditFilePath),
    visible: () => true,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
    now: Date.now,
  });
  const sample = {
    source: 'live',
    workspaceId: 'a',
    correlationKey: c.correlationKey,
    eventKind: 'pr_attention',
    prSignals: [],
    sessionOwnership: 'none',
    hadActiveWatch: false,
    humanAction: 'accept',
    outcome: 'completed',
    summary: 'private',
    recordedAt: Date.now(),
    caseId: c.id,
    decisionId,
  } as const;
  episodes.append(sample);
  episodes.append({ ...sample, decisionId: 'other' });
  episodes.append({ ...sample, caseId: 'other' });
  episodes.append({
    ...sample,
    caseId: undefined,
    decisionId: undefined,
    correlationKey: inboxEpisodeUndoCorrelationKey('a', 'exec'),
    humanAction: 'undo',
  });
  episodes.append({
    ...sample,
    correlationKey: inboxEpisodeUndoCorrelationKey('a', 'missing-audit'),
    humanAction: 'undo',
  });
  const excludedUndo = episodes.append({
    ...sample,
    caseId: undefined,
    decisionId: undefined,
    correlationKey: inboxEpisodeUndoCorrelationKey('a', 'orphan-audit'),
    humanAction: 'undo',
  });
  expect(excludedUndo.episode?.id).toBeTruthy();
  const audit: InboxAuditEntry = {
    actionId: 'archive',
    executionId: 'exec',
    kind: 'archive_session',
    workspaceId: 'a',
    sessionId: 'archived',
    eventId: 'other',
    eventVersion: '1',
    mergedEvents: [{ eventId: first.id, eventVersion: first.version }],
    title: 'private',
    status: 'undone',
    executedAt: 1,
    canUndo: false,
  };
  const app = express();
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: {},
    inbox,
    registry,
    executor: {
      listAudit: () => [
        audit,
        { ...audit, workspaceId: 'b' },
        { ...audit, mergedEvents: undefined },
      ],
    } as unknown as InboxAgentExecutor,
    config: () => ({ env: {} }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(req, res, next) {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  const path = '/daemon/inbox/agent/events/1/trace';
  const get = (n: string) =>
    api
      .get(`/daemon/inbox/agent/events/${n}/trace`)
      .set('Authorization', 'Bearer test')
      .expect('Cache-Control', 'no-store');
  await api.get(path).set('Authorization', 'Bearer other').expect(403);
  await get('1').set('Origin', 'https://example.invalid').expect(401);
  for (const n of ['0', '-1', '01', '1.0', '9007199254740992'])
    await get(n).expect(400);
  await get('3').expect(404);
  const result = await get('1').expect(200);
  expect(result.body).toMatchObject({
    eventNumber: 1,
    sessionId: 'source',
    cases: [
      {
        caseId: c.id,
        decisions: [{ id: decisionId, action: 'resume_session' }],
        executions: [{ decisionId, sessionId: 'target', acknowledged: true }],
      },
    ],
    audit: [{ executionId: 'exec', sessionId: 'archived' }],
  });
  expect(result.body.episodes).toHaveLength(3);
  expect(result.body.episodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ decisionId }),
      expect.objectContaining({ humanAction: 'undo' }),
    ]),
  );
  expect(result.body.episodes).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: excludedUndo.episode!.id }),
    ]),
  );
  expect(result.text).not.toContain('private');
  expect(result.text).not.toContain(key);
  expect((await get('2').expect(200)).body).toMatchObject({
    cases: [{ caseId: c.id, decisions: [], executions: [] }],
    audit: [],
    episodes: [],
  });
  rt.routeFileSystemFactory.sshWorkspace = true;
  expect((await get('1').expect(200)).body.episodes).toEqual([]);
  rt.trusted = false;
  await get('1').expect(404);
  rt.trusted = true;
  await get('1').expect(200);
  writeFileSync(join(home, 'settings.json'), '{}');
  expect(inbox.lookup(1)).toEqual(first);
  await get('1').expect(404);
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  await get('2').expect(200);
  await inbox.stop();
  expect(inbox.current()).toEqual([second]);
  await get('2').expect(404);
});

it('keeps trace unavailable behind the agent gates when the case journal cannot load', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-cases-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      serve: {
        inboxAgent: { ...DEFAULT_INBOX_AGENT_SETTINGS, workspaceIds: ['a'] },
      },
    }),
  );
  const auditFilePath = join(home, 'audit');
  mkdirSync(`${auditFilePath}.cases`);
  const rt = {
    workspaceId: 'a',
    workspaceCwd: home,
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
  } as unknown as WorkspaceRegistry;
  const app = express();
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: {},
    inbox: {
      current: () => [],
      subscribe: () => () => {},
      lookup: () => undefined,
      prBinding: () => undefined,
    },
    registry,
    executor: { listAudit: () => [] } as unknown as InboxAgentExecutor,
    config: () => ({ env: {} }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(req, res, next) {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  const path = '/daemon/inbox/agent/events/1/trace';
  await api
    .get(path)
    .set('Authorization', 'Bearer other')
    .expect(403)
    .expect('Cache-Control', 'no-store');
  await api
    .get(path)
    .set('Authorization', 'Bearer test')
    .set('Origin', 'https://example.invalid')
    .expect(401)
    .expect('Cache-Control', 'no-store');
  for (const n of ['0', 'abc', '01']) {
    await api
      .get(`/daemon/inbox/agent/events/${n}/trace`)
      .set('Authorization', 'Bearer test')
      .expect(400)
      .expect('Cache-Control', 'no-store')
      .expect({ error: 'Invalid event number' });
  }
  await api
    .get(path)
    .set('Authorization', 'Bearer test')
    .expect(503)
    .expect('Cache-Control', 'no-store')
    .expect({ error: 'Inbox trace unavailable' });
});

it('keeps recovered proposals exact when another decision and episodes exist on a later version', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-reproposal-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const settings = {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    workspaceIds: ['a'],
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: false },
  };
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  const auditFilePath = join(home, 'audit');
  const store = createInboxCaseStore({
    file: `${auditFilePath}.cases`,
    visible: () => true,
    settingsRevision: () => 1,
    canRedirect: () => false,
  });
  const event = (version: string, eventNumber: number) => ({
    eventNumber,
    id: 'ci',
    version,
    workspaceId: 'a',
    sessionId: 'source',
    kind: 'pr_attention',
    summary: 'CI',
    occurredAt: 1,
  });
  const e1 = event('1', 1);
  const e2 = event('2', 2);
  const e3 = event('3', 3);
  const signal = {
    workspaceId: 'a',
    source: { repository: 'github.com/org/repo', pr: 7 },
    title: 'PR',
    summary: 'CI',
    event: { id: e1.id, version: e1.version },
  };
  const c = store.ingest(signal).case;
  const p1 = store.propose(
    c.id,
    store.analyze(c.id, c.revision).revision,
    {
      action: 'resume_session',
      targetSessionId: 's1',
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
    },
    [],
    'automatic',
  );
  const d1 = p1.decision!.id;
  store.recoverRef('ci', '1', '2');
  const retried = store.decide(c.id, {
    revision: p1.revision,
    choice: 'retry',
  });
  const p2 = store.propose(
    c.id,
    store.analyze(c.id, retried.revision).revision,
    {
      action: 'resume_session',
      targetSessionId: 's2',
      settingsRevision: 1,
      reason: 'fix2',
      expectedOutcome: 'green',
    },
    [],
    'automatic',
  );
  const d2 = p2.decision!.id;
  const { key } = store.reserve(c.id, p2.revision, d2);
  store.acknowledge(c.id, key, {
    id: 'ack2',
    sessionId: 's2',
    turnId: 't2',
  });
  store.ingest({ ...signal, event: { id: e3.id, version: e3.version } });
  const episodes = createInboxEpisodeStore({
    file: resolveInboxEpisodesFilePath(auditFilePath),
    visible: () => true,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
    now: Date.now,
  });
  const sample = {
    source: 'live',
    workspaceId: 'a',
    correlationKey: c.correlationKey,
    eventKind: 'pr_attention',
    prSignals: [],
    sessionOwnership: 'none',
    hadActiveWatch: false,
    humanAction: 'accept',
    outcome: 'completed',
    summary: 'private',
    recordedAt: Date.now(),
    caseId: c.id,
  } as const;
  episodes.append({ ...sample, decisionId: d1 });
  episodes.append({ ...sample, decisionId: d2 });
  const rt = {
    workspaceId: 'a',
    workspaceCwd: home,
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
  } as unknown as WorkspaceRegistry;
  const app = express();
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: {},
    inbox: {
      current: () => [e3],
      subscribe: () => () => {},
      lookup: (eventNumber) =>
        [e1, e2, e3].find((item) => item.eventNumber === eventNumber),
      prBinding: () => undefined,
    },
    registry,
    executor: { listAudit: () => [] } as unknown as InboxAgentExecutor,
    config: () => ({ env: {} }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(_req, _res, next) {
      next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  const trace = async (eventNumber: number) =>
    (
      await api
        .get(`/daemon/inbox/agent/events/${eventNumber}/trace`)
        .set('Authorization', 'Bearer test')
        .expect(200)
    ).body;
  const first = await trace(e1.eventNumber);
  expect(first.cases).toEqual([
    {
      caseId: c.id,
      decisions: [
        {
          id: d1,
          action: 'resume_session',
          targetSessionId: 's1',
        },
      ],
      history: expect.arrayContaining([
        expect.objectContaining({
          state: 'pending',
          reason: 'retry',
          decisionId: d1,
        }),
      ]),
      executions: [],
    },
  ]);
  expect(first.episodes).toEqual([
    expect.objectContaining({
      caseId: c.id,
      decisionId: d1,
    }),
  ]);
  expect(JSON.stringify(first)).not.toContain('private');
  expect(JSON.stringify(first)).not.toContain(d2);
  const second = await trace(e2.eventNumber);
  expect(second.cases[0].decisions).toEqual([
    {
      id: d1,
      action: 'resume_session',
      targetSessionId: 's1',
    },
    { id: d2, action: 'resume_session', targetSessionId: 's2' },
  ]);
  expect(second.cases[0].executions).toEqual([
    expect.objectContaining({ decisionId: d2, sessionId: 's2' }),
  ]);
  expect(second.episodes).toHaveLength(2);
  const third = await trace(e3.eventNumber);
  expect(third.cases[0].decisions).toEqual([]);
  expect(third.episodes).toEqual([]);
});

it('shows the ready decision in automatic retry history after restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-retry-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const settings = {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    workspaceIds: ['a'],
  };
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  const auditFilePath = join(home, 'audit');
  const event = {
    eventNumber: 1,
    id: 'ci',
    version: '1',
    workspaceId: 'a',
    sessionId: 'source',
    kind: 'pr_attention',
    summary: 'CI',
    occurredAt: 1,
  };
  const ref = { id: event.id, version: event.version };
  const decisionId = 'd1';
  writeFileSync(
    `${auditFilePath}.cases`,
    JSON.stringify([
      {
        case: {
          id: 'case-retry',
          correlationKey: 'corr',
          workspaceId: 'a',
          eventRefs: [ref],
          policyIds: [],
          state: 'ready',
          title: 'PR',
          summary: 'CI',
          revision: 3,
          attempts: 1,
          createdAt: 1,
          updatedAt: 2,
          decision: {
            id: decisionId,
            caseRevision: 2,
            action: 'resume_session',
            targetSessionId: 'target',
            settingsRevision: 0,
            reason: 'fix',
            expectedOutcome: 'green',
          },
        },
        seen: [ref],
        proposals: [
          {
            id: decisionId,
            action: 'resume_session',
            targetSessionId: 'target',
            eventRefs: [ref],
          },
        ],
        history: [
          { at: 1, state: 'analyzing', reason: 'analysis' },
          {
            at: 2,
            state: 'ready',
            reason: 'automatic',
            decisionId,
          },
        ],
        feedback: [],
        intents: [],
        ready: { revision: 2, decisionId },
        review: false,
      },
    ]),
    { mode: 0o600 },
  );
  const rt = {
    workspaceId: 'a',
    workspaceCwd: home,
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
  } as unknown as WorkspaceRegistry;
  const app = express();
  app.use(express.json());
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: { refresh: async () => true },
    inbox: {
      current: () => [event],
      lookup: (eventNumber) => (eventNumber === 1 ? event : undefined),
      prBinding: () => undefined,
      subscribe: () => () => {},
      durable: () => true,
      fingerprint: () => undefined,
      refs: () => [event],
      closedIds: () => [],
      resolvedPrAttention: () => new Map(),
      restored: false,
    },
    registry,
    executor: {
      listAudit: () => [],
      onUndo: () => () => {},
    } as unknown as InboxAgentExecutor,
    config: () => ({
      modelProviders: {
        openai: [
          {
            id: 'm',
            baseUrl: 'https://example.invalid/v1',
            envKey: 'LOCAL',
          },
        ],
      },
      env: { LOCAL: 'fixture' },
    }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(_req, _res, next) {
      next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  const initial = await api
    .get('/daemon/inbox/agent/settings')
    .set('Authorization', 'Bearer test')
    .expect(200);
  expect(initial.body.modelServiceIds).toEqual(['m(openai)']);
  const patched = await api
    .patch('/daemon/inbox/agent/settings')
    .set('Authorization', 'Bearer test')
    .send({
      revision: initial.body.revision,
      settings: {
        ...DEFAULT_INBOX_AGENT_SETTINGS,
        mode: 'assist',
        modelServiceId: initial.body.modelServiceIds[0],
        workspaceIds: ['a'],
      },
    });
  expect(patched.status).toBe(200);
  await vi.waitFor(
    async () => {
      const res = await api
        .get('/daemon/inbox/agent/events/1/trace')
        .set('Authorization', 'Bearer test')
        .expect(200);
      expect(res.body.cases?.[0]?.history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            state: 'pending',
            reason: 'retry',
            decisionId,
          }),
        ]),
      );
    },
    { timeout: 5000 },
  );
});

it('returns trace unavailable rather than omitting episodes when learning storage cannot load', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-episodes-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      serve: {
        inboxAgent: { ...DEFAULT_INBOX_AGENT_SETTINGS, workspaceIds: ['a'] },
      },
    }),
  );
  const auditFilePath = join(home, 'audit');
  mkdirSync(`${auditFilePath}.episodes.json`);
  const rt = {
    workspaceId: 'a',
    workspaceCwd: home,
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
  } as unknown as WorkspaceRegistry;
  const event = {
    eventNumber: 1,
    id: 'ci',
    version: '1',
    workspaceId: 'a',
    sessionId: 'source',
    kind: 'pr_attention',
    summary: 'CI',
    occurredAt: 1,
  };
  const app = express();
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: {},
    inbox: {
      current: () => [event],
      subscribe: () => () => {},
      lookup: (eventNumber) => (eventNumber === 1 ? event : undefined),
      prBinding: () => undefined,
    },
    registry,
    executor: { listAudit: () => [] } as unknown as InboxAgentExecutor,
    config: () => ({ env: {} }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(_req, _res, next) {
      next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  await api
    .get('/daemon/inbox/agent/events/1/trace')
    .set('Authorization', 'Bearer test')
    .expect(503)
    .expect('Cache-Control', 'no-store')
    .expect({ error: 'Inbox trace unavailable' });
});
