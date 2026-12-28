/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import express from 'express';
import request from 'supertest';
import { startDaemonInboxAgent } from './daemon-agent.js';
import { createInboxKnowledgePreferenceStore } from './knowledge-preference-store.js';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { startInboxAgentRunner } from './agent-runner.js';
import {
  createInboxCaseExecution,
  type InboxExecutionDeps,
} from './case-execution.js';
import type { InboxPrSnapshot } from './case-result.js';
import { createInboxCaseStore } from './case-store.js';
import * as model from './conversation-model.js';
import {
  createInboxActionExecutor,
  type InboxArchiveAdmissionPhase,
} from './executor.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';
import { gh, mkColdChats, mkSum, sig } from './inbox-fixtures.test-helper.js';

const dispatch = { action: 'dispatch_playbook', playbookId: 'maintain_pr' };
const source = { repository: 'github.com/org/repo', pr: 7 };
const pr = { url: gh(7), number: 7, source: 'create' as const };
const reply = (choice: object) =>
  JSON.stringify({ choice, reason: 'UNTRUSTED', expectedOutcome: 'UNTRUSTED' });

afterEach(() => {
  vi.restoreAllMocks();
});
async function fixture(singleEvent = false) {
  const sessions: Array<ReturnType<typeof mkSum>> = [];
  const f = await mkColdChats('inbox-s6-', {
    sessions,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  onTestFinished(() => rm(f.base, { recursive: true, force: true }));
  const { rt, ws, base } = f;
  Object.assign(rt.env, { effectiveEnv: { HOME: base, QWEN_HOME: base } });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
  const workspaceId = rt.workspaceId;
  const dev = randomUUID();
  await f.writeRec(dev);
  const live = (sessionId: string) =>
    mkSum({ sessionId, workspaceCwd: ws, prs: [pr] });
  sessions.push(live(dev));
  const registry = {
    getByWorkspaceId: () => rt,
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (id: string) =>
      sessions.some((s) => s.sessionId === id)
        ? { kind: 'found', runtime: rt }
        : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const settings: InboxAgentSettings = {
    ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
    mode: 'automatic',
    modelServiceId: 'm',
    workspaceIds: [workspaceId],
    policies: [
      {
        id: 'p',
        name: 'PR',
        enabled: true,
        workspaceIds: [workspaceId],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'automatic',
        allowedActions: [
          'dispatch_playbook',
          'create_session',
          'resume_session',
          'archive_session',
        ],
        allowedPlaybooks: ['maintain_pr'],
      },
    ],
  };
  const view = {
    revision: 1,
    settings,
    workspaceIds: [workspaceId, 'visible'],
    modelServiceIds: ['m'],
  };
  const open = () =>
    createInboxCaseStore({
      file: join(base, 'cases.json'),
      settingsRevision: () => view.revision,
      visible: () => true,
      canRedirect: () => false,
    });
  const store = open();
  const signals = [
    'failingCi',
    'conflict',
    'changesRequested',
    'unresolvedThreads',
  ] as const;
  const facts = signals
    .slice(0, singleEvent ? 1 : signals.length)
    .map((signal) => {
      const event = {
        workspaceId,
        sessionId: dev,
        kind: 'pr_attention',
        id: signal,
        version: '1',
        summary: 'UNTRUSTED',
        occurredAt: 1,
      };
      return {
        event,
        evidence: {
          workspaceId,
          sessionId: dev,
          state: 'idle' as const,
          watching: false,
          prs: [
            {
              ...pr,
              eventId: signal,
              version: '1',
              role: 'create' as const,
              status: 'human' as const,
              signal,
            },
          ],
        },
      };
    });
  const snapshot: InboxPrSnapshot = {
    workspaceId,
    repository: 'github.com/Org/Repo',
    number: 7,
    head: 'a'.repeat(40),
    checksHead: 'a'.repeat(40),
    checks: 'failed',
    conflict: true,
    behind: false,
    changesRequested: true,
    threads: [{ id: 'review', resolved: false }],
    complete: true,
    get coveredRefs() {
      return facts.map(({ event }) => ({
        id: event.id,
        version: event.version,
      }));
    },
    facts,
  };
  const ingest = (id: string, version: string) =>
    store.ingest({
      workspaceId,
      source,
      title: 'PR',
      summary: 'PR',
      event: { id, version },
    });
  for (const { event } of facts) ingest(event.id, event.version);
  const id = store.list().items[0]!.id;
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(reply(dispatch));
  vi.spyOn(model, 'completeInboxDecisionWithUsage').mockImplementation(
    async (...args) => ({
      text: await model.completeInboxDecision(...args),
      metadata: { configuredModel: 'm', outputTokens: 7 },
    }),
  );
  const archiveSession = vi.fn(
    async (
      _runtime: typeof rt,
      _sessionId: string,
      guard?: (phase: InboxArchiveAdmissionPhase) => void | Promise<void>,
    ): Promise<
      { ok: true; maintenanceError?: string } | { ok: false; reason: string }
    > => {
      guard?.('before_close');
      guard?.('after_close');
      return { ok: true };
    },
  );
  const idle = { value: true };
  const executor = createInboxActionExecutor({
    auditFilePath: join(base, 'audit.json'),
    maxAuditEntries: 1,
    getTrustedRuntime: () => rt,
    isEventVersionCurrent: () => true,
    isSessionIdle: () => idle.value,
    hasActivePrWatch: async () => false,
    archiveSession,
    unarchiveSession: async () => ({ ok: true }),
    dispatchPrompt: async () => {
      throw new Error('unrestricted');
    },
  });
  type Adapter = NonNullable<InboxExecutionDeps['restricted']>;
  const proofs = new Map<string, Awaited<ReturnType<Adapter['admit']>>>();
  const admit = vi.fn<Adapter['admit']>(async (op) => {
    op.assertCurrent();
    if (op.action === 'create_session') {
      await f.writeRec(op.sessionId);
      sessions.push({
        ...live(op.sessionId),
        prs: [{ ...pr, state: 'merged' as const }],
      });
    }
    if (op.action === 'resume_session') sessions.push(live(op.sessionId));
    const proof = {
      durable: true as const,
      key: op.key,
      workspaceId,
      action: op.action,
      id: randomUUID(),
      sessionId: op.sessionId,
      turnId: op.action === 'create_session' ? undefined : randomUUID(),
    };
    proofs.set(op.key, proof);
    return proof;
  });
  const supports = vi.fn(() => true);
  const deps: InboxExecutionDeps = {
    store,
    service: { current: () => view },
    registry,
    executor,
    collectPrWatches: async () => new Map(),
    model: (id) => ({
      id,
      label: id,
      model: id,
      protocol: 'openai',
      registryRouteKey: id,
      endpoint: 'https://example.invalid',
      apiKey: 'fixture',
    }),
    snapshot: () => snapshot,
    targetCurrent: () => true,
    result: () => undefined,
    restricted: { admit, supports, lookup: async (_, key) => proofs.get(key) },
  };
  const hooks = () => createInboxCaseExecution(deps);
  const current = () => deps.store.get(id).case;
  const decide = async (choice: object = dispatch) => {
    run.mockResolvedValueOnce(reply(choice));
    const h = hooks();
    await h.decide(h.work()[0]!, 1, sig());
    return current();
  };
  const execute = async (budget = true, signal = sig()) => {
    const h = hooks();
    await h.execute(h.work()[0]!, 1, signal, () => budget);
    return current();
  };
  const pass = () => {
    Object.assign(snapshot, {
      checks: 'passed',
      conflict: false,
      changesRequested: false,
      threads: [{ id: 'review', resolved: true }],
    });
    deps.result = () => snapshot;
  };
  return {
    ...f,
    dev,
    live,
    sessions,
    settings,
    view,
    store,
    open,
    admit,
    supports,
    proofs,
    archiveSession,
    executor,
    idle,
    snapshot,
    facts,
    id,
    hooks,
    deps,
    run,
    decide,
    execute,
    current,
    ingest,
    pass,
  };
}

it('captures only structured observations before hold, even if logging fails', async () => {
  const f = await fixture();
  f.settings.mode = 'observe';
  f.settings.learning = { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true };
  const outcome = vi.fn();
  f.deps.onCaseOutcome = outcome;
  let atCapture: ReturnType<typeof f.current> | undefined;
  const capture = vi.fn(() => {
    atCapture = f.current();
    throw new Error('unavailable');
  });
  f.deps.onObservation = capture;
  const c = await f.decide();
  expect(capture).toHaveBeenCalledExactlyOnceWith({
    workspaceId: c.workspaceId,
    caseId: c.id,
    caseRevision: c.revision - 1,
    ...dispatch,
    prSignals: expect.arrayContaining(['failingCi', 'conflict']),
    usage: { configuredModel: 'm', outputTokens: 7 },
  });
  expect(atCapture).toMatchObject({
    state: 'analyzing',
    revision: c.revision - 1,
  });
  expect(c.state).toBe('awaiting_user');
  expect(c.decision).toBeUndefined();
  expect(f.store.get(c.id).history.at(-1)?.reason).toBe('simulated');
  expect(f.hooks().work()).toEqual([]);
  expect(f.admit).not.toHaveBeenCalled();
  expect(outcome).not.toHaveBeenCalled();
});

it.each(['disabled', 'invalid', 'automatic'])(
  'skips observation for %s',
  async (kind) => {
    const f = await fixture();
    if (kind !== 'automatic') f.settings.mode = 'observe';
    f.settings.learning = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: kind !== 'disabled',
    };
    const capture = vi.fn();
    f.deps.onObservation = capture;
    await f.decide(kind === 'invalid' ? { action: 'unknown' } : dispatch);
    expect(capture).not.toHaveBeenCalled();
  },
);

it.each(['learning', 'scope', 'case'])(
  'drops an observation when %s changes during planning',
  async (change) => {
    const f = await fixture();
    f.settings.mode = 'observe';
    f.settings.learning = { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true };
    const capture = vi.fn();
    f.deps.onObservation = capture;
    f.run.mockImplementationOnce(async () => {
      if (change === 'learning')
        f.settings.learning = DEFAULT_INBOX_AGENT_LEARNING;
      if (change === 'scope') f.settings.workspaceIds = [];
      if (change === 'case') f.store.hold(f.id, f.current().revision, 'stale');
      return reply(dispatch);
    });
    const hooks = f.hooks();
    await hooks.decide(hooks.work()[0]!, 1, sig());
    expect(f.run).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    expect(f.current().decision).toBeUndefined();
  },
);

async function archiveReady(
  f: Awaited<ReturnType<typeof fixture>>,
): Promise<ReturnType<typeof f.hooks>> {
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
    archive: 'on_completion',
    archiveDelayMinutes: 1,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  await f.decide({ action: 'create_session' });
  await f.execute();
  await f.decide();
  await f.execute();
  f.pass();
  const h = f.hooks();
  await h.reconcile(f.id);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  await h.reconcile(f.id);
  await f.decide({ action: 'archive_session' });
  return h;
}

it('runs S2 through S5 with one bounded prompt, no self-trigger, and accepts only complete latest evidence', async () => {
  const f = await fixture();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 6000);
  const h = f.hooks();
  const runner = startInboxAgentRunner({
    ...h,
    file: join(f.base, 'runner'),
    inbox: {
      current: () => f.facts.map((x) => x.event),
      subscribe: () => () => {},
    },
    accept: () => true,
  });
  onTestFinished(() => runner.stop());
  await vi.waitFor(() => expect(f.current().state).toBe('running'), {
    timeout: 5000,
  });
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.admit).toHaveBeenCalledTimes(1);
  const op = f.admit.mock.calls[0]![0];
  expect(op).toMatchObject({
    ...dispatch,
    sessionId: f.dev,
    prompt: expect.stringContaining('PR #7'),
  });
  expect(JSON.stringify(op)).not.toContain('UNTRUSTED');
  const turn = f.proofs.get(op.key)!;
  expect(
    f.store.ingest({
      workspaceId: f.rt.workspaceId,
      source: { sessionId: f.dev, turnId: turn.turnId! },
      event: { id: 'worker', version: '1' },
      title: '',
      summary: '',
    }).accepted,
  ).toBe(false);
  await h.reconcile(f.id);
  expect(f.current().state).toBe('running');
  f.pass();
  for (const change of [
    { threads: [] },
    { coveredRefs: [] },
    { checksHead: 'b'.repeat(40) },
    { head: 'b'.repeat(40), checksHead: 'b'.repeat(40) },
    { checks: 'pending' as const },
    { complete: false },
    { repository: 'github.com/org/other' },
  ]) {
    f.deps.result = () => ({ ...f.snapshot, ...change });
    await h.reconcile(f.id);
    expect(f.current().state).toBe('running');
  }
  f.pass();
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
  expect(f.open().journal(f.id).feedback.at(-1)?.outcome).toBe('completed');
});

async function daemonFixture(create = false) {
  const f = await fixture(true);
  if (create) {
    f.sessions.length = 0;
    Object.assign(f.settings.session, {
      allowCreate: true,
      useWorktree: false,
    });
    f.run.mockResolvedValue(reply({ action: 'create_session' }));
  }
  vi.stubEnv('QWEN_HOME', f.base);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const config = () => ({
    env: { LOCAL: 'test' },
    modelProviders: {
      openai: [
        { id: 'm', envKey: 'LOCAL', baseUrl: 'https://example.invalid/v1' },
      ],
    },
  });
  const route = model.inboxRoutes(config())[0]!;
  const settings = { ...f.settings, mode: 'assist', modelServiceId: route.id };
  await writeFile(
    join(f.base, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  Object.assign(f.deps.registry, { list: () => [f.rt] });
  let notify!: () => void;
  const events: Array<(typeof f.facts)[number]['event']> = [];
  const refresh = vi.fn(async () => true);
  function start() {
    const app = express();
    app.use(express.json());
    const agent = startDaemonInboxAgent(app, {
      registry: f.deps.registry,
      executor: f.executor,
      config,
      runtimeToken: 'test',
      strictGate: (_, __, next) => next(),
      isClosing: () => false,
      auditFilePath: join(f.base, 'agent'),
      inbox: {
        current: () => events,
        prBinding: () => undefined,
        subscribe: (fn) => {
          notify = fn;
          return () => {};
        },
      },
      adapters: {
        ...f.deps,
        resolvePr: () => source,
        refresh,
        result: (...args) => f.deps.result(...args),
      },
    });
    const api = request(app);
    const base = '/daemon/inbox/agent/cases';
    const auth = { Authorization: 'Bearer test' };
    return {
      stop: agent.stop,
      status: async () =>
        (await api.get('/daemon/inbox/agent/status').set(auth).expect(200))
          .body,
      list: async () => (await api.get(base).set(auth).expect(200)).body.items,
      detail: async (id: string) =>
        (await api.get(`${base}/${id}`).set(auth).expect(200)).body,
      decide: (id: string, body: object) =>
        api.post(`${base}/${id}/decision`).set(auth).send(body),
    };
  }
  return { f, start, route, refresh, events, notify: () => notify() };
}

it('wires persisted maintenance advice through daemon case execution', async () => {
  const { f, start, route, events, notify } = await daemonFixture();
  const workspaceId = f.rt.workspaceId;
  const store = createInboxKnowledgePreferenceStore({
    file: join(f.base, 'agent.knowledge.json'),
    canAccess: (id) => id === workspaceId,
  });
  const scope = {
    workspaceId,
    eventKind: 'pr_attention',
    prSignal: 'conflict',
  } as const;
  expect(
    store.save(
      workspaceId,
      [
        { ...scope, routine: 'development', preference: 'high_capability' },
        { ...scope, routine: 'maintenance', preference: 'flash' },
      ],
      'empty',
    ),
  ).toBe(true);
  const inboxAgent = {
    ...f.settings,
    mode: 'assist',
    modelServiceId: route.id,
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
  };
  await writeFile(
    join(f.base, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent } }),
  );
  const agent = start();
  try {
    events.push(f.facts[0]!.event);
    notify();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    notify();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    const [selected, prompt] = f.run.mock.calls[0]!;
    expect(selected.id).toBe(route.id);
    expect(prompt).toContain('"preference":"flash"');
    expect(prompt).not.toContain('high_capability');
    expect(f.admit).not.toHaveBeenCalled();
  } finally {
    await agent.stop();
  }
});

it.each([false, true])(
  'charges creation only with current approval and fresh evidence (restart: %s)',
  async (restart) => {
    const { f, start, refresh, events, notify } = await daemonFixture(true);
    let agent = start();
    try {
      events.push(f.facts[0]!.event);
      notify();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
      notify();
      await vi.waitFor(async () =>
        expect((await agent.list())[0].decision?.action).toBe('create_session'),
      );
      const [c] = await agent.list();
      refresh.mockResolvedValue(false);
      await agent
        .decide(c.id, {
          revision: c.revision,
          decisionId: c.decision.id,
          choice: 'accept',
        })
        .expect(200);
      expect((await agent.status()).createdLastDay).toBe(0);
      expect(f.admit).not.toHaveBeenCalled();
      if (restart) {
        await agent.stop();
        refresh.mockResolvedValue(true);
        agent = start();
        const [pending] = await agent.list();
        expect(pending.state).toBe('pending');
        expect(pending.decision).toBeUndefined();
        expect(await agent.status()).toMatchObject({
          createdLastDay: 0,
          callsLastHour: 1,
        });
        expect(f.admit).not.toHaveBeenCalled();
        return;
      }
      refresh.mockResolvedValue(true);
      notify();
      await vi.waitFor(async () =>
        expect((await agent.list())[0].state).toBe('pending'),
      );
      expect((await agent.status()).createdLastDay).toBe(1);
      expect(f.admit).toHaveBeenCalledTimes(1);
    } finally {
      await agent.stop();
    }
  },
);

it('drives a real case from collector to approved admission and reconciles after restart', async () => {
  const { f, start, route, refresh, events, notify } = await daemonFixture();
  let agent = start();
  try {
    events.push(f.facts[0]!.event);
    notify();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    notify();
    await vi.waitFor(
      async () => expect((await agent.list())[0].decision).toBeDefined(),
      { timeout: 5000 },
    );
    const [c] = await agent.list();
    expect(c.state).toBe('awaiting_user');
    expect(f.run.mock.calls[0]![0]).toEqual(route);
    expect(f.admit).not.toHaveBeenCalled();
    const body = {
      revision: c.revision,
      decisionId: c.decision.id,
      choice: 'accept',
    };
    refresh.mockResolvedValue(false);
    await agent.decide(c.id, body).expect(200);
    await agent.decide(c.id, body).expect(409);
    expect((await agent.list())[0].state).toBe('ready');
    expect(f.admit).not.toHaveBeenCalled();
    refresh.mockResolvedValue(true);
    notify();
    await vi.waitFor(
      async () => expect((await agent.list())[0].state).toBe('running'),
      { timeout: 5000 },
    );
    await agent.stop();
    f.pass();
    refresh.mockResolvedValue(false);
    agent = start();
    expect((await agent.list())[0].state).toBe('running');
    refresh.mockRejectedValueOnce(new Error('offline'));
    notify();
    expect((await agent.list())[0].state).toBe('running');
    refresh.mockResolvedValue(true);
    notify();
    await vi.waitFor(async () =>
      expect((await agent.list())[0].state).toBe('completed'),
    );
    expect(refresh).toHaveBeenCalledWith(
      expect.objectContaining({ id: c.id }),
      expect.objectContaining({ turnId: expect.any(String) }),
      expect.any(AbortSignal),
    );
    expect(f.admit).toHaveBeenCalledTimes(1);
    expect(f.run).toHaveBeenCalledTimes(1);
  } finally {
    await agent.stop();
  }
});

it('keeps stale approvals blocked after restart while allowing rejection and cancellation', async () => {
  const { f, start, events, notify } = await daemonFixture();
  let agent = start();
  try {
    events.push(f.facts[0]!.event);
    notify();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    notify();
    await vi.waitFor(
      async () => expect((await agent.list())[0]?.decision).toBeDefined(),
      { timeout: 5000 },
    );
    const [c] = await agent.list();
    expect(c.state).toBe('awaiting_user');
    await agent.stop();
    agent = start();
    const [restarted] = await agent.list();
    expect(restarted).toMatchObject({ id: c.id, state: 'awaiting_user' });
    const decision = {
      revision: restarted.revision,
      decisionId: restarted.decision.id,
    };
    await agent
      .decide(restarted.id, { ...decision, choice: 'accept' })
      .expect(409);
    const rejected = await agent
      .decide(restarted.id, { ...decision, choice: 'reject' })
      .expect(200);
    expect(rejected.body.state).toBe('awaiting_user');
    const cancelled = await agent
      .decide(restarted.id, {
        revision: rejected.body.revision,
        decisionId: decision.decisionId,
        choice: 'cancel',
      })
      .expect(200);
    expect(cancelled.body.state).toBe('cancelled');
  } finally {
    await agent.stop();
  }
});

it('correlates ready and merged notifications as human review without planning or completion', async () => {
  const { f, start, events, notify } = await daemonFixture();
  const agent = start();
  try {
    events.push(f.facts[0]!.event);
    notify();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    notify();
    await vi.waitFor(
      async () => expect((await agent.list())[0]?.decision).toBeDefined(),
      { timeout: 5000 },
    );
    const [c] = await agent.list();
    expect(c.state).toBe('awaiting_user');
    const calls = f.run.mock.calls.length;
    events[0] = {
      ...f.facts[0]!.event,
      version: '2',
      kind: 'pr_ready_to_merge',
    };
    notify();
    await vi.waitFor(async () =>
      expect((await agent.list())[0]?.eventRefs).toEqual([
        { id: c.eventRefs[0]!.id, version: '2' },
      ]),
    );
    const [ready] = await agent.list();
    expect(ready).toMatchObject({ state: 'awaiting_user' });
    expect(ready.decision).toBeUndefined();
    expect((await agent.status()).queued).toBe(0);
    expect((await agent.detail(ready.id)).history.at(-1).reason).toBe(
      'pr_ready_to_merge',
    );
    events[0] = {
      ...f.facts[0]!.event,
      version: '3',
      kind: 'pr_merged_cleanup',
    };
    notify();
    await vi.waitFor(async () =>
      expect((await agent.list())[0]?.eventRefs).toEqual([
        { id: c.eventRefs[0]!.id, version: '3' },
      ]),
    );
    const [merged] = await agent.list();
    expect(merged).toMatchObject({ state: 'awaiting_user' });
    expect(merged.decision).toBeUndefined();
    expect((await agent.status()).queued).toBe(0);
    expect((await agent.detail(merged.id)).history.at(-1).reason).toBe(
      'pr_merged_cleanup',
    );
    expect(f.run.mock.calls.length).toBe(calls);
  } finally {
    await agent.stop();
  }
});

it('intersects policies for secondary signals on a single PR event', async () => {
  const f = await fixture(true);
  const policy = f.settings.policies[0]!;
  policy.prSignals = ['failingCi'];
  f.settings.policies.push({
    ...policy,
    id: 'review',
    prSignals: ['unresolvedThreads'],
    allowedPlaybooks: [],
  });
  expect((await f.decide()).state).toBe('awaiting_user');
  expect(f.run).not.toHaveBeenCalled();
});

it('admits a single approved maintenance turn covering four signals', async () => {
  const f = await fixture(true);
  f.settings.mode = 'assist';
  const c = await f.decide();
  f.store.decide(c.id, {
    revision: c.revision,
    decisionId: c.decision!.id,
    choice: 'accept',
  });
  expect((await f.execute()).state).toBe('running');
  expect(f.admit).toHaveBeenCalledTimes(1);
});

it('checks capacity before marking a lost last-slot admission as not delivered', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  await f.decide({ action: 'create_session' });
  const supportsCalls: Array<{ reserved?: boolean } | undefined> = [];
  const supports = f.supports as unknown as {
    mockImplementation(
      fn: (
        workspaceId: string,
        action: string,
        sessionId?: string,
        options?: { reserved?: boolean },
      ) => boolean,
    ): void;
  };
  supports.mockImplementation((_workspaceId, _action, _sessionId, options) => {
    supportsCalls.push(options);
    if (options?.reserved === true) return true;
    return supportsCalls.length <= 2;
  });
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.store.journal(f.id).intents).toEqual([]);
  expect(f.store.journal(f.id).feedback.at(-1)).toMatchObject({
    outcome: 'not_delivered',
  });
  expect([...f.store.scheduling()].map((c) => c.id)).not.toContain(f.id);
  expect(supportsCalls.at(-1)).toEqual({ reserved: false });
  const reopened = f.open();
  expect([...reopened.scheduling()].map((c) => c.id)).not.toContain(f.id);
  expect(() =>
    reopened.retry(f.id, reopened.get(f.id).case.revision),
  ).not.toThrow();
});

it('releases the intent when restricted admission reports definite non-delivery', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  await f.decide({ action: 'create_session' });
  f.admit.mockRejectedValueOnce(
    new RestrictedNotDeliveredError(new Error('TotalSessionLimitExceeded')),
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.store.journal(f.id).intents).toEqual([]);
  expect(f.store.journal(f.id).feedback.at(-1)).toMatchObject({
    outcome: 'not_delivered',
  });
  expect([...f.store.scheduling()].map((c) => c.id)).not.toContain(f.id);
  const reopened = f.open();
  expect(() =>
    reopened.retry(f.id, reopened.get(f.id).case.revision),
  ).not.toThrow();
});

it('releases a confirmed non-delivered creation intent after workspace revocation', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  let visible = true;
  const store = createInboxCaseStore({
    file: join(f.base, 'cases.json'),
    settingsRevision: () => f.view.revision,
    visible: () => visible,
    canRedirect: () => false,
  });
  f.deps.store = store;
  await f.decide({ action: 'create_session' });
  f.admit.mockImplementationOnce(async () => {
    visible = false;
    f.view.workspaceIds = [];
    f.settings.workspaceIds = [];
    throw new RestrictedNotDeliveredError(new Error('workspace revoked'));
  });
  const row = f.hooks().work()[0]!;
  await f.hooks().execute(row, 1, sig(), () => true);
  expect(visible).toBe(false);
  expect(() => store.get(f.id)).toThrow();
  visible = true;
  f.view.workspaceIds = [f.rt.workspaceId, 'visible'];
  f.settings.workspaceIds = [f.rt.workspaceId];
  expect(store.get(f.id).case.state).toBe('awaiting_user');
  expect(store.journal(f.id).intents).toEqual([]);
  expect(store.journal(f.id).feedback.at(-1)).toMatchObject({
    outcome: 'not_delivered',
  });
  expect([...f.open().scheduling()].map((c) => c.id)).not.toContain(f.id);
});

it('serializes concurrent duplicates and recovers an uncertain admission by exact key after restart', async () => {
  const f = await fixture();
  await f.decide();
  const real = f.admit.getMockImplementation()!;
  f.admit.mockImplementationOnce(async (op) => {
    await real(op);
    throw new Error('lost response');
  });
  await Promise.all([f.execute(), f.execute()]);
  expect(f.current().state).toBe('awaiting_user');
  expect(f.admit).toHaveBeenCalledTimes(1);
  f.deps.store = f.open();
  const h = f.hooks();
  const row = h.work()[0]!;
  expect(row.phase).toBe('running');
  await h.execute(row, 1, sig(), () => true);
  const proof = [...f.proofs.values()][0]!;
  const adapter = f.deps.restricted!;
  const lookup = adapter.lookup;
  adapter.lookup = async () => ({ ...proof, workspaceId: 'other' });
  await expect(h.reconcile(f.id)).rejects.toThrow();
  expect(f.current().state).toBe('awaiting_user');
  adapter.lookup = lookup;
  await h.reconcile(f.id);
  expect(f.current().state).toBe('running');
  expect(f.admit).toHaveBeenCalledTimes(1);
  f.pass();
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
});

it.each([
  'version',
  'head',
  'revoked',
  'trust',
  'mode',
  'budget',
  'watch',
  'busy',
  'capability',
  'revision',
  'policy',
  'abort',
])('blocks %s before delivery even after approval', async (reason) => {
  const f = await fixture();
  f.settings.mode = 'assist';
  const c = await f.decide();
  expect(c.state).toBe('awaiting_user');
  f.store.decide(c.id, {
    revision: c.revision,
    decisionId: c.decision!.id,
    choice: 'accept',
  });
  const controller = new AbortController();
  if (reason === 'version') f.facts[0]!.event.version = '2';
  if (reason === 'head')
    f.snapshot.head = f.snapshot.checksHead = 'b'.repeat(40);
  if (reason === 'revoked') f.settings.workspaceIds = [];
  if (reason === 'trust') Object.assign(f.rt, { trusted: false });
  if (reason === 'mode') f.settings.mode = 'observe';
  if (reason === 'watch') f.deps.collectPrWatches = async () => undefined;
  if (reason === 'busy') f.sessions[0]!.hasActivePrompt = true;
  if (reason === 'capability') f.supports.mockReturnValue(false);
  if (reason === 'revision') f.view.revision++;
  if (reason === 'policy') f.settings.policies[0]!.allowedPlaybooks = [];
  if (reason === 'abort')
    f.deps.collectPrWatches = async () => {
      controller.abort();
      return new Map();
    };
  await f.execute(reason !== 'budget', controller.signal);
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.store.journal(c.id).intents).toEqual([]);
});

it.each(['success', 'failure'])(
  'binds creation, restarts cooldown for fresh evidence and handles archive %s',
  async (outcome) => {
    const f = await fixture();
    f.sessions.length = 0;
    Object.assign(f.settings.session, {
      allowCreate: true,
      useWorktree: false,
      archive: 'on_completion',
      archiveDelayMinutes: 1,
    });
    f.settings.limits.maxAttemptsPerCase = 3;
    await f.decide({ action: 'create_session' });
    const bound = await f.execute();
    expect(bound).toMatchObject({
      state: 'pending',
      sessionId: f.sessions[0]!.sessionId,
    });
    expect(f.admit).toHaveBeenCalledTimes(1);
    await f.decide();
    expect((await f.execute()).state).toBe('running');
    f.pass();
    const h = f.hooks();
    await h.reconcile(f.id);
    expect(f.current().state).toBe('verifying');
    expect([...f.open().reconciling()]).toEqual([f.current()]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    f.ingest('failingCi', '2');
    f.facts[0]!.event.version = '2';
    f.facts[0]!.evidence.prs[0]!.version = '2';
    await h.reconcile(f.id);
    expect(f.current().state).toBe('verifying');
    clock.mockReturnValue(Date.now() + 61000);
    await h.reconcile(f.id);
    expect(f.current().state).toBe('pending');
    await f.decide({ action: 'archive_session' });
    if (outcome === 'failure')
      f.archiveSession.mockResolvedValueOnce({
        ok: false,
        reason: 'not found',
      });
    await f.execute();
    await h.reconcile(f.id);
    if (outcome === 'failure') {
      expect(f.current().state).toBe('awaiting_user');
      expect(f.open().journal(f.id).feedback.at(-1)?.outcome).toBe(
        'not_delivered',
      );
      expect(h.work()).toEqual([]);
      return;
    }
    expect(f.current().state).toBe('completed');
    expect(f.archiveSession).toHaveBeenCalledTimes(1);
    const audit = f.executor.listAudit()[0]!;
    expect(audit.canUndo).toBe(true);
    expect([...f.open().reconciling()]).toEqual([f.current()]);
    await f.executor.undo(audit.executionId);
    await f.executor.execute({ actionIds: ['unrelated'], confirmed: true });
    expect(f.executor.listAudit()[0]!.actionId).toBe('unrelated');
    await h.reconcile(f.id);
    expect(f.open().journal(f.id).feedback.at(-1)?.feedback).toBe('undo');
    expect([...f.open().reconciling()]).toEqual([]);
    expect(f.executor.isAutopilotSuppressed(audit)).toBe(true);
  },
);

it('archives after the target goes offline on close while still rechecking admission', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
    archive: 'on_completion',
    archiveDelayMinutes: 1,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  await f.decide({ action: 'create_session' });
  await f.execute();
  await f.decide();
  await f.execute();
  f.pass();
  const h = f.hooks();
  await h.reconcile(f.id);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  await h.reconcile(f.id);
  await f.decide({ action: 'archive_session' });
  let closed = false;
  const phases: string[] = [];
  f.deps.targetCurrent = () => !closed;
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      closed = true;
      assertAdmission!('after_close');
      phases.push('archived');
      return { ok: true };
    },
  );
  expect((await f.execute()).state).toBe('running');
  expect(phases).toEqual(['archived']);
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
});

it('rejects post-close admission changes after the archive starts', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, {
    allowCreate: true,
    useWorktree: false,
    archive: 'on_completion',
    archiveDelayMinutes: 1,
  });
  f.settings.limits.maxAttemptsPerCase = 3;
  await f.decide({ action: 'create_session' });
  await f.execute();
  await f.decide();
  await f.execute();
  f.pass();
  const h = f.hooks();
  await h.reconcile(f.id);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  await h.reconcile(f.id);
  await f.decide({ action: 'archive_session' });
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      f.view.revision++;
      expect(() => assertAdmission!('after_close')).toThrow();
      return { ok: false, reason: 'aborted' };
    },
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()[0]?.status).toBe('failed');
});

it.each(['succeeded', 'failed'] as const)(
  'reconciles a rotated archive audit without stranding the case (%s)',
  async (outcome) => {
    const f = await fixture();
    f.sessions.length = 0;
    Object.assign(f.settings.session, {
      allowCreate: true,
      useWorktree: false,
      archive: 'on_completion',
      archiveDelayMinutes: 1,
    });
    f.settings.limits.maxAttemptsPerCase = 3;
    await f.decide({ action: 'create_session' });
    await f.execute();
    await f.decide();
    await f.execute();
    f.pass();
    const h = f.hooks();
    await h.reconcile(f.id);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    await h.reconcile(f.id);
    await f.decide({ action: 'archive_session' });
    const decisionId = f.current().decision!.id;
    if (outcome === 'failed')
      f.archiveSession.mockResolvedValueOnce({
        ok: false,
        reason: 'not found',
      });
    await f.execute();
    await f.executor.execute({ actionIds: ['unrelated'], confirmed: true });
    expect(f.executor.archiveProof(decisionId)).toBeUndefined();
    f.deps.store = f.open();
    const reopened = f.hooks();
    await reopened.reconcile(f.id);
    await reopened.reconcile(f.id);
    if (outcome === 'failed') {
      expect(f.current().state).toBe('awaiting_user');
      expect(f.open().journal(f.id).feedback.at(-1)?.outcome).toBe(
        'not_delivered',
      );
      expect(reopened.work()).toEqual([]);
      return;
    }
    expect(f.current().state).toBe('completed');
    expect(reopened.work()).toEqual([]);
  },
);

it('records an applied archive with maintenance failure as succeeded with undo and receipt', async () => {
  const f = await fixture();
  const h = await archiveReady(f);
  f.archiveSession.mockResolvedValueOnce({
    ok: true,
    maintenanceError: 'scheduled task lifecycle update failed',
  });
  expect((await f.execute()).state).toBe('running');
  const audit = f.executor.listAudit()[0]!;
  expect(audit).toMatchObject({
    status: 'succeeded',
    canUndo: true,
    detail: expect.stringContaining('scheduled task lifecycle update failed'),
  });
  expect(f.open().journal(f.id).intents.at(-1)?.receipt?.sessionId).toBe(
    f.current().sessionId,
  );
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
  expect((await f.executor.undo(audit.executionId)).status).toBe('undone');
});

it('keeps post-close admission valid when the closed target invalidates snapshots', async () => {
  const f = await fixture();
  const h = await archiveReady(f);
  const original = f.deps.snapshot;
  let closed = false;
  f.deps.snapshot = (c) => (closed ? undefined : original(c));
  const phases: string[] = [];
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      closed = true;
      assertAdmission!('after_close');
      phases.push('closed');
      return { ok: true };
    },
  );
  expect((await f.execute()).state).toBe('running');
  expect(phases).toEqual(['closed']);
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
});

it('rejects changed PR evidence observed after close', async () => {
  const f = await fixture();
  await archiveReady(f);
  const original = f.deps.snapshot;
  let closed = false;
  f.deps.snapshot = (c) => {
    const snapshot = original(c);
    return closed && snapshot
      ? { ...snapshot, checks: 'failed' as const, conflict: true }
      : snapshot;
  };
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      closed = true;
      expect(() => assertAdmission!('after_close')).toThrow();
      return { ok: false, reason: 'evidence changed' };
    },
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()[0]?.status).toBe('failed');
});

it('pauses archive when another session binds the PR during close', async () => {
  const f = await fixture();
  await archiveReady(f);
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      f.sessions.push(f.live(randomUUID()));
      await expect(assertAdmission!('verify_after_close')).rejects.toThrow();
      return { ok: false, reason: 'ownership changed' };
    },
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()[0]?.status).toBe('failed');
});

it('does not complete a running case when live session evidence is not current', async () => {
  const f = await fixture();
  await f.decide();
  await f.execute();
  for (const fact of f.facts) {
    if (fact.evidence) (fact.evidence as { state: string }).state = 'busy';
  }
  f.pass();
  await f.hooks().reconcile(f.id);
  expect(f.current().state).toBe('awaiting_user');
  expect(f.open().journal(f.id).feedback.at(-1)).toMatchObject({
    feedback: 'result',
    outcome: 'verification_failed',
  });
});

it('refuses a non-current round-end result even when the latest snapshot is current', async () => {
  const f = await fixture();
  await f.decide();
  await f.execute();
  f.pass();
  const stale = structuredClone({
    ...f.snapshot,
    coveredRefs: f.snapshot.coveredRefs.map((ref) => ({ ...ref })),
    facts: f.facts.map((fact) => structuredClone(fact)),
  });
  for (const fact of stale.facts) {
    if (fact.evidence) (fact.evidence as { state: string }).state = 'busy';
  }
  f.deps.result = () => stale;
  await f.hooks().reconcile(f.id);
  expect(f.current().state).toBe('awaiting_user');
  expect(f.open().journal(f.id).feedback.at(-1)).toMatchObject({
    feedback: 'result',
    outcome: 'verification_failed',
  });
});

it('rejects a head rewrite during close using the round-end head fallback', async () => {
  const f = await fixture();
  await archiveReady(f);
  const target = f.current().sessionId!;
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      await f.write(
        `${target}.pr.json`,
        JSON.stringify({
          prs: [
            {
              ...pr,
              state: 'merged',
              activity: {
                observedAt: new Date().toISOString(),
                headSha: 'b'.repeat(40),
              },
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      );
      await expect(assertAdmission!('verify_after_close')).rejects.toThrow();
      return { ok: false, reason: 'ownership changed' };
    },
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()[0]?.status).toBe('failed');
});

it('releases without archiving when the target is no longer idle at lock time', async () => {
  const f = await fixture();
  await archiveReady(f);
  f.idle.value = false;
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()).toHaveLength(0);
  expect(f.open().journal(f.id).feedback.at(-1)).toMatchObject({
    feedback: 'result',
    outcome: 'admission_blocked',
  });
});

it.each(['busy', 'watching', 'empty-facts'] as const)(
  'waits when the latest snapshot is not current while round-end evidence passed (%s)',
  async (mode) => {
    const f = await fixture();
    await f.decide();
    await f.execute();
    f.pass();
    const valid = {
      ...f.snapshot,
      coveredRefs: f.snapshot.coveredRefs.map((ref) => ({ ...ref })),
      facts: f.facts.map((fact) => structuredClone(fact)),
    };
    f.deps.result = () => valid;
    if (mode === 'busy') {
      (f.facts[0]!.evidence as { state: string }).state = 'busy';
    } else if (mode === 'watching') {
      (f.facts[0]!.evidence as { watching?: boolean }).watching = true;
    } else {
      (f.snapshot as unknown as { facts: unknown[] }).facts = [];
    }
    await f.hooks().reconcile(f.id);
    expect(f.current().state).toBe('running');
    const reopened = f.open();
    expect(reopened.get(f.id).case.state).toBe('running');
    expect(reopened.journal(f.id).feedback.at(-1)?.outcome).not.toBe(
      'completed',
    );
  },
);

it('rejects head changes to the pre-close owner during archive close', async () => {
  const f = await fixture();
  await archiveReady(f);
  const target = f.current().sessionId!;
  const binding = {
    ...pr,
    state: 'merged' as const,
    activity: {
      observedAt: new Date().toISOString(),
      headSha: 'a'.repeat(40),
    },
  };
  const sidecar = (value: typeof binding) =>
    JSON.stringify({
      prs: [{ ...value, createdAt: new Date().toISOString() }],
    });
  await f.write(`${target}.pr.json`, sidecar(binding));
  f.archiveSession.mockImplementationOnce(
    async (_rt, _sid, assertAdmission) => {
      assertAdmission!('before_close');
      await f.write(
        `${target}.pr.json`,
        sidecar({
          ...binding,
          activity: {
            observedAt: new Date().toISOString(),
            headSha: 'b'.repeat(40),
          },
        }),
      );
      await expect(assertAdmission!('verify_after_close')).rejects.toThrow();
      return { ok: false, reason: 'ownership changed' };
    },
  );
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.executor.listAudit()[0]?.status).toBe('failed');
});

it('registers an archive receipt from the strict result even when the proof rotates before acceptance', async () => {
  const f = await fixture();
  const h = await archiveReady(f);
  const proof = vi.spyOn(f.executor, 'archiveProof').mockReturnValue(undefined);
  expect((await f.execute()).state).toBe('running');
  expect(f.open().journal(f.id).intents.at(-1)?.receipt?.sessionId).toBe(
    f.current().sessionId,
  );
  await h.reconcile(f.id);
  await h.reconcile(f.id);
  expect(f.current().state).toBe('completed');
  expect(proof).toHaveBeenCalled();
});

it('does not accept a transient acknowledgement and recovers a created UUID once', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  Object.assign(f.settings.session, { allowCreate: true, useWorktree: false });
  const adapter = f.deps.restricted!;
  const lookup = adapter.lookup;
  adapter.lookup = async () => undefined;
  await f.decide({ action: 'create_session' });
  expect((await f.execute()).state).toBe('awaiting_user');
  f.deps.store = f.open();
  adapter.lookup = lookup;
  await f.hooks().reconcile(f.id);
  expect(f.current()).toMatchObject({
    state: 'pending',
    sessionId: f.sessions[0]!.sessionId,
  });
  expect(f.admit).toHaveBeenCalledTimes(1);
});

it('releases a known unsent creation after the second watch check fails', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  f.settings.session.allowCreate = true;
  await f.decide({ action: 'create_session' });
  let checks = 0;
  f.deps.collectPrWatches = async () =>
    ++checks === 1 ? new Map() : undefined;
  const c = await f.execute();
  expect(checks).toBe(2);
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.hooks().work()).toEqual([]);
  expect(f.open().retry(c.id, c.revision).state).toBe('pending');
});

it('holds exhausted cases and does not pass a behind PR', async () => {
  const f = await fixture();
  f.settings.limits.maxAttemptsPerCase = 1;
  await f.decide();
  await f.execute();
  f.pass();
  f.snapshot.behind = true;
  await f.hooks().reconcile(f.id);
  expect(f.current().state).toBe('awaiting_user');
  f.snapshot.behind = false;
  f.store.retry(f.id, f.current().revision);
  f.settings.policies[0]!.allowedActions.push('complete_case');
  expect((await f.decide({ action: 'complete_case' })).state).toBe(
    'awaiting_user',
  );
  expect(f.run).toHaveBeenCalledTimes(1);
});

it('requires a durable turn on explicit cold resume', async () => {
  const f = await fixture();
  f.sessions.length = 0;
  await f.write(
    `${f.dev}.pr.json`,
    JSON.stringify({ prs: [{ ...pr, createdAt: new Date().toISOString() }] }),
  );
  await f.decide({ action: 'resume_session' });
  const real = f.admit.getMockImplementation()!;
  f.admit.mockImplementationOnce(async (op) => ({
    ...(await real(op)),
    turnId: undefined,
  }));
  expect((await f.execute()).state).toBe('awaiting_user');
  expect(f.admit.mock.calls[0]![0].action).toBe('resume_session');
  await f.hooks().reconcile(f.id);
  expect(f.current().state).toBe('running');
});

it('folds new evidence into the running case and stops at the attempt cap', async () => {
  const f = await fixture();
  const h = f.hooks();
  await f.decide();
  await f.execute();
  f.ingest('failingCi', '2');
  expect(h.work()[0]?.phase).toBe('running');
  f.facts[0]!.event.version = '2';
  f.facts[0]!.evidence.prs[0]!.version = '2';
  f.deps.result = () => f.snapshot;
  await h.reconcile(f.id);
  expect(f.current().state).toBe('pending');
  await f.decide();
  await f.execute();
  await h.reconcile(f.id);
  expect(f.current()).toMatchObject({ state: 'awaiting_user', attempts: 2 });
  expect(h.work()).toEqual([]);
  expect(f.admit).toHaveBeenCalledTimes(2);
});
