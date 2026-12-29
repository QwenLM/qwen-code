/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it as test, onTestFinished, vi } from 'vitest';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { DEFAULT_INBOX_AGENT_SETTINGS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { inspectCaseResult } from './case-result.js';
import { createInboxCaseStore } from './case-store.js';
import { startInbox } from './collector.js';
import { gh, mkColdChats, mkSum } from './inbox-fixtures.test-helper.js';
import { createInboxPrEvidence } from './pr-evidence.js';
import * as sources from './pr-evidence-runtime.js';
import express from 'express';
import request from 'supertest';
import * as model from './conversation-model.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import type { InboxAgentExecutor } from './executor.js';
import * as github from './pr-evidence-github.js';
import * as admission from './restricted-admission.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';
const it = test.skipIf(process.platform === 'win32');
const head = 'a'.repeat(40);
function response() {
  const check = {
    __typename: 'CheckRun',
    id: 'ci',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
  };
  const contexts = {
    totalCount: 1,
    pageInfo: { hasNextPage: false },
    nodes: [check],
  };
  const rollup = { state: 'FAILURE', contexts };
  const commit = { oid: head, statusCheckRollup: rollup };
  const threads = {
    totalCount: 1,
    pageInfo: { hasNextPage: false },
    nodes: [{ id: 'thread', isResolved: false }],
  };
  const pr = {
    url: gh(7),
    number: 7,
    state: 'OPEN',
    isDraft: false,
    headRefOid: head,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
    reviewDecision: 'CHANGES_REQUESTED',
    commits: { nodes: [{ commit }] },
    reviewThreads: threads,
  };
  return { pr, threads, commit, rollup, contexts, check };
}
async function setup() {
  const sessions: BridgeSessionSummary[] = [];
  const f = await mkColdChats('inbox-evidence-', {
    sessions,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  const { ws, rt, base } = f;
  const { workspaceId } = rt;
  const sessionId = randomUUID();
  const binding: SessionPrInfo = {
    number: 7,
    url: gh(7),
    state: 'open',
    source: 'create',
    activity: {
      headSha: head,
      observedAt: new Date().toISOString(),
      checks: 'failing',
      reviewDecision: 'changes_requested',
      unresolvedReviewThreads: 1,
      mergeable: 'mergeable',
      mergeStateStatus: 'unstable',
    },
  };
  const row = mkSum({ sessionId, workspaceCwd: ws, prs: [binding] });
  sessions.push(row);
  await f.writeRec(sessionId);
  Object.assign(rt.env, {
    effectiveEnv: {
      HOME: base,
      QWEN_HOME: base,
      PATH: `${base}:/usr/bin:/bin`,
    },
  });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
  await writeFile(
    join(base, 'gh'),
    `#!/bin/sh
[ "$1 $2 $3 $4" = "api graphql --hostname github.com" ] || exit 1
printf '%s\\n' "$@" >> calls
/bin/cat response
`,
    { mode: 0o700 },
  );
  const remote = response();
  const respond = () =>
    writeFile(
      join(ws, 'response'),
      JSON.stringify({ data: { repository: { pullRequest: remote.pr } } }),
    );
  await respond();
  const calls = () => readFile(join(ws, 'calls'), 'utf8');
  const registry = {
    primary: rt,
    list: () => [rt],
    getByWorkspaceId: () => rt,
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (id: string) =>
      sessions.some((s) => s.sessionId === id)
        ? { kind: 'found', runtime: rt }
        : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const inbox = startInbox(
    registry,
    base,
    0,
    async () => [],
    () => {},
  );
  onTestFinished(async () => {
    await inbox.stop();
    await rm(base, { recursive: true, force: true });
  });
  const settings = {
    ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
    mode: 'automatic' as const,
    workspaceIds: [workspaceId],
    policies: [
      {
        id: 'p-default',
        name: 'Default',
        enabled: true,
        workspaceIds: [workspaceId],
        eventKinds: ['pr_attention' as const],
        instructions: '',
        mode: 'assist' as const,
        allowedActions: ['escalate_human' as const, 'defer' as const],
        allowedPlaybooks: [],
      },
    ],
  };
  const service = {
    current: () => ({
      settings,
      revision: 1,
      workspaceIds: [workspaceId],
      modelServiceIds: [],
    }),
  };
  const store = createInboxCaseStore({
    file: join(base, 'cases'),
    visible: () => true,
    canRedirect: () => false,
    settingsRevision: () => 1,
  });
  const deps = { registry, inbox, store, service };
  const e = createInboxPrEvidence(deps);
  const event = inbox.current()[0]!;
  const c = store.ingest({
    workspaceId,
    source: e.source(event)!,
    event: { id: event.id, version: event.version },
    title: 'test',
    summary: 'test',
  }).case;
  const request = {
    workspaceId,
    workspaceIds: [workspaceId],
    pr: binding,
    caseId: c.id,
    decisionId: 'd',
    session: settings.session,
  };
  return {
    ...f,
    e,
    deps,
    store,
    inbox,
    c,
    event,
    binding,
    row,
    sessions,
    sessionId,
    workspaceId,
    remote,
    respond,
    calls,
    request,
  };
}
async function daemon(action = '') {
  const f = await setup();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.stubEnv('QWEN_HOME', f.base);
  const app = express();
  app.use(express.json());
  const auth = { Authorization: 'Bearer test' };
  const api = request(app);
  const base = '/daemon/inbox/agent';
  const config = () => ({
    env: { LOCAL: 'test' },
    modelProviders: {
      openai: [{ id: 'm', envKey: 'LOCAL', baseUrl: 'http://127.0.0.1:1/v1' }],
    },
  });
  const settings = {
    ...f.deps.service.current().settings,
    modelServiceId: model.inboxRoutes(config())[0]!.id,
  };
  if (action === 'create_session') {
    settings.session.strategy = 'new_per_case';
    settings.session.allowCreate = true;
  }
  if (action === 'resume_session') {
    f.sessions.length = 0;
    await f.write(
      `${f.sessionId}.pr.json`,
      JSON.stringify({
        prs: [{ ...f.binding, createdAt: new Date().toISOString() }],
      }),
    );
  }
  await writeFile(
    join(f.base, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  const factory = vi.spyOn(admission, 'createInboxRestrictedAdmission');
  const agent = startDaemonInboxAgent(app, {
    ...f.deps,
    config,
    executor: {} as InboxAgentExecutor,
    runtimeToken: 'test',
    strictGate: (_, __, next) => next(),
    isClosing: () => false,
    auditFilePath: join(f.base, 'audit'),
  });
  onTestFinished(async () => {
    await agent.stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const get = (path: string) => api.get(base + path).set(auth);
  const emit = () =>
    f.inbox.observePrs(f.rt, f.sessionId, [
      {
        ...f.binding,
        activity: { ...f.binding.activity!, mergeable: 'conflicting' },
      },
    ]);
  return { ...f, factory, agent, get, emit, api, auth, base, settings };
}
it.each(['create_session', 'resume_session', 'dispatch_playbook'])(
  'uses default PR evidence but denies ordinary ACP %s',
  async (action) => {
    const f = await daemon(action);
    const restricted = f.factory.mock.results[0]!.value as ReturnType<
      typeof admission.createInboxRestrictedAdmission
    >;
    const supports = vi.spyOn(restricted, 'supports');
    const admit = vi.spyOn(restricted, 'admit');
    const complete = vi.spyOn(model, 'completeInboxDecision').mockResolvedValue(
      JSON.stringify({
        choice: { action: 'escalate_human' },
        reason: 'review',
        expectedOutcome: 'manual',
      }),
    );
    expect((await f.get('/cases')).body.items).toEqual([]);
    const inspect = vi.spyOn(sources, 'inspectPrSources');
    f.emit();
    const [c] = (await f.get('/cases')).body.items;
    expect(c.state).toBe('pending');
    await f.api
      .post(f.base + '/preview')
      .set(f.auth)
      .send({ settings: f.settings, eventRefs: c.eventRefs })
      .expect(200);
    expect(inspect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6000);
    await vi.waitFor(
      async () => {
        expect((await f.get('/cases')).body.items[0].decision?.action).toBe(
          'escalate_human',
        );
      },
      { timeout: 8000 },
    );
    expect((await f.calls()).match(/query=/g)).toHaveLength(1);
    expect(supports.mock.calls[0]).toEqual(
      action === 'create_session'
        ? [f.workspaceId, action]
        : action === 'dispatch_playbook'
          ? [f.workspaceId, action, f.sessionId, 'maintain_pr']
          : [f.workspaceId, action, f.sessionId],
    );
    expect(supports.mock.results[0]?.value).toBe(false);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![1]).not.toMatch(
      /"action":"(create_session|resume_session|dispatch_playbook)"/,
    );
    expect(admit).not.toHaveBeenCalled();
    expect(f.rt.bridge.sendPrompt).not.toHaveBeenCalled();
  },
  10000,
);
it.each(['pause', 'untrust', 'remove', 'stop'])(
  'aborts a default evidence read on %s',
  async (action) => {
    const f = await daemon();
    const read = vi.spyOn(github, 'readInboxPullRequest').mockImplementation(
      async (_, __, ___, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(undefined), {
            once: true,
          });
        }),
    );
    f.emit();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const signal = read.mock.calls[0]![3];
    expect(signal.aborted).toBe(false);
    if (action === 'pause') {
      const { revision } = (await f.get('/settings')).body;
      await f.api
        .patch(f.base + '/settings')
        .set(f.auth)
        .send({ revision, settings: DEFAULT_INBOX_AGENT_SETTINGS })
        .expect(200);
    } else if (action === 'stop') await f.agent.stop();
    else {
      if (action === 'remove')
        Object.assign(f.deps.registry, {
          list: () => [],
          getByWorkspaceId: () => undefined,
        });
      else Object.assign(f.rt, { trusted: false });
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(signal.aborted).toBe(true);
  },
);
it('previews an omitted zero thread count only with a current comments observation', async () => {
  const { e, binding, inbox, rt, sessionId } = await setup();
  const activity = { ...binding.activity!, unresolvedReviewThreads: undefined };
  for (const commentsObservedAt of [
    undefined,
    '2020-01-01T00:00:00Z',
    activity.observedAt,
  ]) {
    inbox.observePrs(rt, sessionId, [
      { ...binding, activity: { ...activity, commentsObservedAt } },
    ]);
    expect(e.fact(inbox.current()[0]!)?.prSignals).toEqual(
      commentsObservedAt === activity.observedAt
        ? ['failingCi', 'changesRequested']
        : undefined,
    );
  }
});
it('binds local preview to the exact observation without reading GitHub', async () => {
  const { e, event, binding, inbox, rt, sessionId, calls } = await setup();
  expect(e.source({ ...event, summary: 'PR #999' })).toEqual({
    repository: 'github.com/org/repo',
    pr: 7,
  });
  expect(e.fact(event)?.prSignals).toEqual([
    'failingCi',
    'changesRequested',
    'unresolvedThreads',
  ]);
  expect(e.fact({ ...event, version: 'other' })).toBeUndefined();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        mergeStateStatus: 'behind',
        mergeable: 'conflicting',
      },
    },
  ]);
  expect(e.source(event)).toBeUndefined();
  expect(e.fact(inbox.current()[0]!)?.prSignals).toEqual([
    'failingCi',
    'conflict',
    'behind',
    'changesRequested',
    'unresolvedThreads',
  ]);
  inbox.observePrs(rt, sessionId, [binding, binding]);
  expect(e.source(inbox.current()[0]!)).toBeUndefined();
  inbox.observePrs(rt, sessionId, [{ ...binding, state: 'merged' }]);
  expect(e.source(inbox.current()[0]!)).toEqual({
    repository: 'github.com/org/repo',
    pr: 7,
  });
  await expect(calls()).rejects.toMatchObject({ code: 'ENOENT' });
});
it('coalesces concurrent refreshes, covers exact refs and revokes a busy target', async () => {
  const { e, c, row, request, sessionId, ws } = await setup();
  expect(
    await Promise.all(Array.from({ length: 1000 }, () => e.refresh(c))),
  ).toEqual(Array(1000).fill(true));
  expect(
    (await readFile(join(ws, 'calls'), 'utf8')).match(/query=/g),
  ).toHaveLength(1);
  expect(await e.refresh(c)).toBe(true);
  const snapshot = e.snapshot(c)!;
  expect(snapshot.coveredRefs).toEqual(c.eventRefs);
  expect(inspectCaseResult(c, snapshot, [])).toMatchObject({
    current: true,
    actionable: true,
    passed: false,
    evidence: {
      head,
      signals: ['failingCi', 'changesRequested', 'unresolvedThreads'],
      threads: ['thread'],
    },
  });
  expect(e.snapshot({ ...c, eventRefs: [] })).toBeUndefined();
  expect(e.targetCurrent(request, 'dispatch_playbook', 'other')).toBe(false);
  expect(e.targetCurrent(request, 'dispatch_playbook', sessionId)).toBe(true);
  row.hasActivePrompt = true;
  expect(e.targetCurrent(request, 'dispatch_playbook', sessionId)).toBe(false);
  expect(e.snapshot(c)).toBeUndefined();
});
it.each([
  'watch',
  'cron',
  'sidecar',
  'trust',
  'event',
  'foreign',
  'invalidate',
] as const)('fails closed synchronously after %s changes', async (kind) => {
  const { e, c, ws, rt, inbox, binding, sessionId, request, sessions, write } =
    await setup();
  expect(await e.refresh(c)).toBe(true);
  if (kind === 'watch' || kind === 'cron') {
    const path =
      kind === 'watch'
        ? join(ws, '.qwen', 'tmp', 'autofix-pr-7-state.json')
        : runWithWorkspaceRuntimeStorage(rt, () => getCronFilePath(ws));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'broken');
  } else if (kind === 'trust') Object.assign(rt, { trusted: false });
  else if (kind === 'sidecar') await write(`${randomUUID()}.pr.json`, 'broken');
  else if (kind === 'event')
    inbox.observePrs(rt, sessionId, [{ ...binding, state: 'closed' }]);
  else if (kind === 'foreign')
    sessions.push(
      mkSum({ sessionId: 'other', workspaceCwd: ws, prs: [binding] }),
    );
  else e.invalidate(rt.workspaceId);
  expect(e.targetCurrent(request, 'dispatch_playbook', sessionId)).toBe(false);
  expect(e.snapshot(c)).toBeUndefined();
});
it.each([
  'head',
  'oid',
  'contexts',
  'threads',
  'review',
  'url',
  'checks',
  'missing',
  'duplicate',
  'draft',
] as const)('rejects incomplete or mismatched %s', async (kind) => {
  const { e, c, remote, respond } = await setup();
  const { pr, commit, threads, contexts } = remote;
  if (kind === 'head') pr.headRefOid = commit.oid = 'b'.repeat(40);
  if (kind === 'oid') commit.oid = 'b'.repeat(40);
  if (kind === 'contexts') contexts.pageInfo.hasNextPage = true;
  if (kind === 'threads') threads.totalCount++;
  if (kind === 'review') Reflect.deleteProperty(pr, 'reviewDecision');
  if (kind === 'url') pr.url = gh(7).replace('org', 'else');
  if (kind === 'checks') {
    contexts.nodes = [];
    contexts.totalCount = 0;
  }
  if (kind === 'missing') Reflect.deleteProperty(commit, 'statusCheckRollup');
  if (kind === 'duplicate') {
    threads.nodes.push(threads.nodes[0]!);
    threads.totalCount++;
  }
  if (kind === 'draft') pr.isDraft = true;
  await respond();
  expect(await e.refresh(c)).toBe(false);
  expect(e.snapshot(c)).toBeUndefined();
});
it('does not authorize work through another repository or another live owner', async () => {
  const { e, c, deps, calls, ws } = await setup();
  execFileSync(
    'git',
    ['remote', 'set-url', 'origin', 'https://github.com/other/repo.git'],
    { cwd: ws },
  );
  expect(await e.refresh(c)).toBe(false);
  execFileSync(
    'git',
    ['remote', 'set-url', 'origin', 'https://github.com/org/repo.git'],
    { cwd: ws },
  );
  vi.spyOn(deps.registry, 'resolveLiveSessionOwner').mockReturnValue({
    kind: 'not_found',
  });
  expect(await e.refresh(c)).toBe(false);
  await expect(calls()).rejects.toMatchObject({ code: 'ENOENT' });
});
it('expires without polling through the five-minute cooldown', async () => {
  const { e, c, calls } = await setup();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    expect(await e.refresh(c)).toBe(true);
    clock.mockReturnValue(Date.now() + 30001);
    expect(e.snapshot(c)).toBeUndefined();
    expect(await e.refresh(c)).toBe(false);
    expect((await calls()).match(/query=/g)).toHaveLength(1);
    clock.mockReturnValue(Date.now() + 300000);
    expect(await e.refresh(c)).toBe(true);
    expect((await calls()).match(/query=/g)).toHaveLength(2);
  } finally {
    clock.mockRestore();
  }
});
it.each(['CANCELLED', 'STALE', 'SKIPPED', 'NEUTRAL'])(
  'never treats %s alone as a passed check',
  async (conclusion) => {
    const { e, c, remote, respond } = await setup();
    remote.rollup.state = 'SUCCESS';
    remote.check.conclusion = conclusion;
    remote.pr.mergeStateStatus = 'CLEAN';
    remote.pr.reviewDecision = 'APPROVED';
    remote.threads.nodes[0]!.isResolved = true;
    await respond();
    expect(await e.refresh(c)).toBe(true);
    expect(inspectCaseResult(c, e.snapshot(c)!, [])).toMatchObject({
      pending: true,
      passed: false,
    });
  },
);
it('does not use an unavailable watch source or publish after in-flight revocation', async () => {
  const { deps, c, calls } = await setup();
  const watches = vi.fn(async () => undefined);
  const e = createInboxPrEvidence({ ...deps, collectPrWatches: watches });
  expect(await e.refresh(c)).toBe(false);
  expect(watches).toHaveBeenCalledOnce();
  const other = createInboxPrEvidence(deps);
  const read = other.refresh(c);
  other.invalidate();
  expect(await read).toBe(false);
  await expect(calls()).rejects.toMatchObject({ code: 'ENOENT' });
});
it('requires the exact completed turn before another read, then validates thread and receipt', async () => {
  const { e, c, store, rt, remote, respond, workspaceId, sessionId, ws, deps } =
    await setup();
  expect(await e.refresh(c)).toBe(true);
  const analyzing = store.analyze(c.id, c.revision);
  const ready = store.propose(
    c.id,
    analyzing.revision,
    {
      settingsRevision: 1,
      action: 'dispatch_playbook',
      targetSessionId: sessionId,
      playbookId: 'maintain_pr',
      reason: 'fix',
      expectedOutcome: 'fixed',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: ['failingCi'] },
  );
  expect(e.snapshot(ready)).toBeUndefined();
  expect(await e.refresh(ready)).toBe(true);
  const { key } = store.reserve(
    c.id,
    ready.revision,
    ready.decision!.id,
    sessionId,
  );
  const turns = createInboxRestrictedTurns(deps.registry, ws);
  const row = await turns.run(
    {
      workspaceId,
      sessionId,
      key,
      caseId: c.id,
      decisionId: ready.decision!.id,
      action: 'dispatch_playbook',
    },
    'test',
    rt,
    {
      extMethod: async (_, params) => {
        const promptId = params['promptId'];
        const turnId = 'actual-turn';
        const path =
          createWorkspaceRuntimeSessionService(rt).getSessionTranscriptPath(
            sessionId,
          );
        await writeFile(
          path,
          JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            version: '0.30.9',
            sessionId,
            cwd: ws,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'turn_result',
            promptId: turnId,
            systemPayload: {
              promptId,
              state: 'completed',
              stopReason: 'end_turn',
              endedAt: Date.now(),
            },
          }) + '\n',
          { flag: 'a' },
        );
        return { sessionId, promptId, terminal: 'completed', turnId };
      },
    },
    () => {},
  );
  const receipt = { id: row.receiptId, turnId: 'actual-turn', sessionId };
  const running = store.acknowledge(c.id, key, receipt);
  expect(e.result(workspaceId, receipt)).toBeUndefined();
  const ledger = runWithWorkspaceRuntimeStorage(rt, () =>
    createWorkspaceRuntimeSessionService(rt).getPromptLedgerPath(sessionId),
  );
  const terminal = (
    turnId: string | undefined,
    terminal: string,
    promptId: string = row.promptId,
  ) =>
    writeFile(
      ledger,
      JSON.stringify({ v: 1, promptId, turnId, terminal, at: Date.now() }) +
        '\n',
    );
  const originalLedger = await readFile(ledger);
  expect(await e.refresh(running)).toBe(false);
  expect(e.result(workspaceId, receipt)).toBeUndefined();
  const proof = turns.completedTurn(workspaceId, key)!;
  const completedTurn = vi.fn(turns.completedTurn);
  const verified = { ...deps, completedTurn };
  const reader = createInboxPrEvidence(verified);
  for (const field of [
    'workspaceId',
    'key',
    'caseId',
    'decisionId',
    'action',
    'receiptId',
    'sessionId',
    'turnId',
    'promptId',
    'terminal',
  ] as const) {
    const mismatch = createInboxPrEvidence({
      ...deps,
      completedTurn: () => ({ ...proof, [field]: 'wrong' }),
    });
    expect(await mismatch.refresh(running)).toBe(false);
  }
  for (const [id, state, prompt] of [
    [undefined, 'completed', proof.promptId],
    ['other', 'completed', proof.promptId],
    [receipt.turnId, 'error', proof.promptId],
    [receipt.turnId, 'completed', receipt.turnId],
  ] as const) {
    await terminal(id, state, prompt);
    expect(await reader.refresh(running)).toBe(false);
  }
  await terminal(receipt.turnId, 'completed');
  await writeFile(
    ledger,
    JSON.stringify({
      v: 1,
      promptId: row.promptId,
      state: 'in_flight',
      at: Date.now(),
    }) + '\n',
    { flag: 'a' },
  );
  expect(await reader.refresh(running)).toBe(false);
  expect(
    (await readFile(join(ws, 'calls'), 'utf8')).match(/query=/g),
  ).toHaveLength(2);
  await writeFile(ledger, Buffer.concat([originalLedger, originalLedger]));
  expect(await reader.refresh(running)).toBe(false);
  await writeFile(ledger, originalLedger);
  remote.check.conclusion = remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'CLEAN';
  remote.pr.reviewDecision = 'APPROVED';
  remote.threads.nodes[0]!.isResolved = true;
  remote.threads.nodes[0]!.id = 'replacement';
  await respond();
  const restarted = createInboxPrEvidence(verified);
  expect(await restarted.refresh(running)).toBe(false);
  remote.threads.nodes[0]!.id = 'thread';
  await respond();
  expect(await reader.refresh(running)).toBe(true);
  expect(completedTurn).toHaveBeenCalledWith(workspaceId, key);
  expect(
    reader.result(workspaceId, { ...receipt, id: 'other' }),
  ).toBeUndefined();
  expect(
    reader.result(workspaceId, { ...receipt, turnId: 'other' }),
  ).toBeUndefined();
  expect(
    inspectCaseResult(running, reader.result(workspaceId, receipt)!, ['thread'])
      ?.passed,
  ).toBe(true);
  expect(reader.snapshot(running)).toEqual(reader.result(workspaceId, receipt));
  const second = createInboxPrEvidence(verified);
  expect(await second.refresh(running)).toBe(true);
  completedTurn.mockReturnValueOnce({ ...proof, promptId: 'other' });
  expect(reader.result(workspaceId, receipt)).toBeUndefined();
  expect(second.result(workspaceId, receipt)).toBeDefined();
  await terminal(receipt.turnId, 'cancelled');
  expect(second.result(workspaceId, receipt)).toBeUndefined();
});
it('accepts a cold bound session when the completed turn proof is verified', async () => {
  const { rt, deps, sessionId, writeRec } = await setup();
  const bound = randomUUID();
  await writeRec(bound);
  const ledger = runWithWorkspaceRuntimeStorage(rt, () =>
    createWorkspaceRuntimeSessionService(rt).getPromptLedgerPath(bound),
  );
  await writeFile(
    ledger,
    `${JSON.stringify({ v: 1, promptId: 'p1', turnId: 't1', terminal: 'completed', at: 1 })}\n`,
  );
  const view = await sources.inspectPrSources(
    deps,
    rt,
    { url: gh(7), number: 7 },
    sessionId,
    bound,
    { turnId: 't1', promptId: 'p1' },
  );
  expect(view?.status(bound)).toBe('cold');
});
it('does not admit ready-to-merge events during pending planning', async () => {
  const { e, store, c, binding, inbox, rt, sessionId } = await setup();
  const now = new Date().toISOString();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        mergeStateStatus: 'clean',
        observedAt: now,
        commentsObservedAt: now,
      },
    },
  ]);
  const readyEvent = inbox.current()[0]!;
  expect(readyEvent.kind).toBe('pr_ready_to_merge');
  store.ingest({
    workspaceId: rt.workspaceId,
    source: e.source(readyEvent)!,
    event: { id: readyEvent.id, version: readyEvent.version },
    title: 'ready',
    summary: 'ready',
  });
  expect(await e.refresh(store.get(c.id).case)).toBe(false);
});
it('keeps checks pending and actionable when checks pass but review requests changes', async () => {
  const { e, store, c, binding, inbox, rt, sessionId, remote, respond } =
    await setup();
  const now = new Date().toISOString();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        checks: 'passing',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 0,
        mergeStateStatus: 'blocked',
        observedAt: now,
        commentsObservedAt: now,
      },
    },
  ]);
  const attention = inbox.current()[0]!;
  expect(attention.kind).toBe('pr_attention');
  store.ingest({
    workspaceId: rt.workspaceId,
    source: e.source(attention)!,
    event: { id: attention.id, version: attention.version },
    title: 'review',
    summary: 'changes requested',
  });
  remote.check.conclusion = 'SUCCESS';
  remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'BLOCKED';
  remote.pr.reviewDecision = 'CHANGES_REQUESTED';
  remote.threads.nodes[0]!.isResolved = true;
  await respond();
  const current = store.get(c.id).case;
  expect(await e.refresh(current)).toBe(true);
  expect(inspectCaseResult(current, e.snapshot(current)!, [])).toMatchObject({
    current: true,
    pending: true,
    actionable: true,
    passed: false,
    evidence: { signals: ['changesRequested'] },
  });
});
async function setupRunningReadOnly() {
  const f = await setup();
  const { e, store, c, rt, ws, workspaceId, deps } = f;
  expect(await e.refresh(c)).toBe(true);
  const privateSessionId = randomUUID();
  f.sessions.push(mkSum({ sessionId: privateSessionId, workspaceCwd: ws }));
  await f.writeRec(privateSessionId);
  const creating = store.analyze(c.id, c.revision);
  const createDecision = store.propose(
    c.id,
    creating.revision,
    {
      settingsRevision: 1,
      action: 'create_session',
      reason: 'create',
      expectedOutcome: 'create',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: ['failingCi'] },
  );
  const { key: createKey } = store.reserve(
    c.id,
    createDecision.revision,
    createDecision.decision!.id,
  );
  const bound = store.acknowledge(c.id, createKey, {
    id: randomUUID(),
    sessionId: privateSessionId,
  });
  const analyzing = store.analyze(c.id, bound.revision);
  const ready = store.propose(
    c.id,
    analyzing.revision,
    {
      settingsRevision: 1,
      action: 'dispatch_playbook',
      targetSessionId: privateSessionId,
      playbookId: 'diagnose_pr_readonly',
      reason: 'diag',
      expectedOutcome: 'diag',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: ['failingCi'] },
  );
  const { key } = store.reserve(
    c.id,
    ready.revision,
    ready.decision!.id,
    privateSessionId,
  );
  const turns = createInboxRestrictedTurns(deps.registry, ws);
  const row = await turns.run(
    {
      workspaceId,
      sessionId: privateSessionId,
      key,
      caseId: c.id,
      decisionId: ready.decision!.id,
      action: 'dispatch_playbook',
      ceiling: 'read-only-workspace',
    },
    'test',
    rt,
    {
      extMethod: async (_, params) => {
        const promptId = String(params['promptId']);
        const turnId = 'actual-turn';
        const path =
          createWorkspaceRuntimeSessionService(rt).getSessionTranscriptPath(
            privateSessionId,
          );
        await writeFile(
          path,
          JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            version: '0.30.9',
            sessionId: privateSessionId,
            cwd: ws,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'turn_result',
            promptId: turnId,
            systemPayload: {
              promptId,
              state: 'completed',
              stopReason: 'end_turn',
              endedAt: Date.now(),
            },
          }) + '\n',
          { flag: 'a' },
        );
        return {
          sessionId: privateSessionId,
          promptId,
          terminal: 'completed',
          turnId,
        };
      },
    },
    () => {},
  );
  const receipt = {
    id: row.receiptId,
    turnId: 'actual-turn',
    sessionId: privateSessionId,
  };
  const running = store.acknowledge(c.id, key, receipt);
  const reader = createInboxPrEvidence({
    ...deps,
    completedTurn: turns.completedTurn,
  });
  return {
    ...f,
    reader,
    receipt,
    running,
    turns,
    privateSessionId,
  };
}

it('refreshes and verifies a running case when the PR becomes ready to merge', async () => {
  const {
    e,
    store,
    c,
    binding,
    inbox,
    rt,
    sessionId,
    remote,
    respond,
    workspaceId,
    reader,
    receipt,
    running,
  } = await setupRunningReadOnly();
  const now = new Date().toISOString();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        mergeStateStatus: 'clean',
        observedAt: now,
        commentsObservedAt: now,
      },
    },
  ]);
  const readyEvent = inbox.current()[0]!;
  expect(readyEvent.kind).toBe('pr_ready_to_merge');
  store.ingest({
    workspaceId,
    source: e.source(readyEvent)!,
    event: { id: readyEvent.id, version: readyEvent.version },
    title: 'ready',
    summary: 'ready',
  });
  const updated = store.get(c.id).case;
  expect(updated.state).toBe(running.state);
  expect(updated.eventRefs[0]!.version).toBe(readyEvent.version);
  remote.check.conclusion = 'SUCCESS';
  remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'CLEAN';
  remote.pr.reviewDecision = 'APPROVED';
  remote.threads.nodes[0]!.isResolved = true;
  await respond();
  expect(await reader.refresh(updated)).toBe(true);
  expect(
    inspectCaseResult(updated, reader.snapshot(updated)!, []),
  ).toMatchObject({ current: true, passed: true, actionable: false });
  expect(reader.result(workspaceId, receipt)?.head).toBe(head);
});

it('refreshes a running read-only case when the PR merges before settlement', async () => {
  const {
    e,
    store,
    c,
    binding,
    inbox,
    rt,
    sessionId,
    workspaceId,
    reader,
    receipt,
    running,
  } = await setupRunningReadOnly();
  inbox.observePrs(rt, sessionId, [{ ...binding, state: 'merged' }]);
  const mergedEvent = inbox.current()[0]!;
  expect(mergedEvent.kind).toBe('pr_merged_cleanup');
  store.ingest({
    workspaceId,
    source: e.source(mergedEvent)!,
    event: { id: mergedEvent.id, version: mergedEvent.version },
    title: 'merged',
    summary: 'merged',
  });
  const updated = store.get(c.id).case;
  expect(updated.state).toBe(running.state);
  expect(updated.eventRefs[0]!.version).toBe(mergedEvent.version);
  expect(await reader.refresh(updated)).toBe(true);
  expect(
    inspectCaseResult(updated, reader.snapshot(updated)!, []),
  ).toMatchObject({ current: true, pending: true, passed: false });
  expect(reader.result(workspaceId, receipt)?.head).toBe(head);
});

it('refreshes a running read-only case only after independently confirming the PR closed', async () => {
  const {
    store,
    c,
    binding,
    inbox,
    rt,
    sessionId,
    remote,
    respond,
    workspaceId,
    reader,
    receipt,
    running,
    deps,
    turns,
    sessions,
    writeRec,
    ws,
  } = await setupRunningReadOnly();
  inbox.observePrs(rt, sessionId, [{ ...binding, state: 'closed' }]);
  const updated = store.get(c.id).case;
  expect(updated.state).toBe(running.state);
  expect(inbox.current()).toEqual([]);
  const negative = createInboxPrEvidence({
    ...deps,
    completedTurn: turns.completedTurn,
  });
  expect(await negative.refresh(updated)).toBe(false);
  remote.pr.state = 'CLOSED';
  await respond();
  const ambiguous = randomUUID();
  sessions.push(
    mkSum({ sessionId: ambiguous, workspaceCwd: ws, prs: [binding] }),
  );
  await writeRec(ambiguous);
  const blocked = createInboxPrEvidence({
    ...deps,
    completedTurn: turns.completedTurn,
  });
  expect(await blocked.refresh(updated)).toBe(false);
  sessions.pop();
  expect(await reader.refresh(updated)).toBe(true);
  expect(reader.snapshot(updated)).toMatchObject({
    closed: true,
    head,
    repository: 'github.com/org/repo',
    number: 7,
  });
  expect(reader.result(workspaceId, receipt)?.closed).toBe(true);
});

it('refreshes and verifies a pending archive-review case on a ready event', async () => {
  const {
    e,
    store,
    c,
    binding,
    inbox,
    rt,
    sessionId,
    remote,
    respond,
    workspaceId,
    deps,
  } = await setup();
  const analyzing = store.analyze(c.id, c.revision);
  const ready = store.propose(
    c.id,
    analyzing.revision,
    {
      settingsRevision: 1,
      action: 'dispatch_playbook',
      targetSessionId: sessionId,
      playbookId: 'diagnose_pr_readonly',
      reason: 'diag',
      expectedOutcome: 'diag',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: ['failingCi'] },
  );
  const { key } = store.reserve(
    c.id,
    ready.revision,
    ready.decision!.id,
    sessionId,
  );
  store.acknowledge(c.id, key, {
    id: randomUUID(),
    sessionId,
    turnId: 't1',
  });
  const now = new Date().toISOString();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        mergeStateStatus: 'clean',
        observedAt: now,
        commentsObservedAt: now,
      },
    },
  ]);
  const readyEvent = inbox.current()[0]!;
  expect(readyEvent.kind).toBe('pr_ready_to_merge');
  store.ingest({
    workspaceId,
    source: e.source(readyEvent)!,
    event: { id: readyEvent.id, version: readyEvent.version },
    title: 'ready',
    summary: 'ready',
  });
  const verifying = store.verify(c.id, store.get(c.id).case.revision);
  const cooldown = store.verified(c.id, verifying.revision, head);
  expect(cooldown.state).toBe('verifying');
  const pending = store.replan(c.id, cooldown.revision);
  expect(pending.state).toBe('pending');
  expect(store.journal(c.id).verified?.head).toBe(head);
  remote.check.conclusion = 'SUCCESS';
  remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'CLEAN';
  remote.pr.reviewDecision = 'APPROVED';
  remote.threads.nodes[0]!.isResolved = true;
  await respond();
  const updated = store.get(c.id).case;
  const reader = createInboxPrEvidence(deps);
  expect(await reader.refresh(updated)).toBe(true);
  expect(
    inspectCaseResult(updated, reader.snapshot(updated)!, [], {
      allowReady: true,
    }),
  ).toMatchObject({ current: true, passed: true, actionable: false });

  const archiveAnalyzing = store.analyze(c.id, updated.revision);
  const readyDecision = store.propose(
    c.id,
    archiveAnalyzing.revision,
    {
      settingsRevision: 1,
      action: 'archive_session',
      targetSessionId: sessionId,
      reason: 'archive',
      expectedOutcome: 'archive',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: [] },
  );
  expect(readyDecision.state).toBe('ready');
  expect(store.journal(c.id).verified?.head).toBe(head);
  const readyCase = store.get(c.id).case;
  expect(await reader.refresh(readyCase)).toBe(true);
  expect(
    inspectCaseResult(readyCase, reader.snapshot(readyCase)!, [], {
      allowReady: true,
    }),
  ).toMatchObject({ current: true, passed: true, actionable: false });
});

it('refreshes a verified complete_case decision on the same ready event', async () => {
  const { e, store, c, binding, inbox, rt, sessionId, remote, respond, deps } =
    await setup();
  const analyzing = store.analyze(c.id, c.revision);
  const ready = store.propose(
    c.id,
    analyzing.revision,
    {
      settingsRevision: 1,
      action: 'dispatch_playbook',
      targetSessionId: sessionId,
      playbookId: 'diagnose_pr_readonly',
      reason: 'diag',
      expectedOutcome: 'diag',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: ['failingCi'] },
  );
  const { key } = store.reserve(
    c.id,
    ready.revision,
    ready.decision!.id,
    sessionId,
  );
  store.acknowledge(c.id, key, {
    id: randomUUID(),
    sessionId,
    turnId: 't1',
  });
  const now = new Date().toISOString();
  inbox.observePrs(rt, sessionId, [
    {
      ...binding,
      activity: {
        ...binding.activity!,
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        mergeStateStatus: 'clean',
        observedAt: now,
        commentsObservedAt: now,
      },
    },
  ]);
  const readyEvent = inbox.current()[0]!;
  expect(readyEvent.kind).toBe('pr_ready_to_merge');
  store.ingest({
    workspaceId: rt.workspaceId,
    source: e.source(readyEvent)!,
    event: { id: readyEvent.id, version: readyEvent.version },
    title: 'ready',
    summary: 'ready',
  });
  const verifying = store.verify(c.id, store.get(c.id).case.revision);
  const cooldown = store.verified(c.id, verifying.revision, head);
  const pending = store.replan(c.id, cooldown.revision);
  expect(pending.state).toBe('pending');
  expect(store.journal(c.id).verified?.head).toBe(head);
  remote.check.conclusion = 'SUCCESS';
  remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'CLEAN';
  remote.pr.reviewDecision = 'APPROVED';
  remote.threads.nodes[0]!.isResolved = true;
  await respond();
  const readyAnalyzing = store.analyze(c.id, pending.revision);
  const complete = store.propose(
    c.id,
    readyAnalyzing.revision,
    {
      settingsRevision: 1,
      action: 'complete_case',
      reason: 'done',
      expectedOutcome: 'done',
    },
    ['policy'],
    'automatic',
    { head, threads: ['thread'], signals: [] },
  );
  expect(complete.state).toBe('ready');
  const completeCase = store.get(c.id).case;
  expect(store.journal(c.id).verified?.head).toBe(head);
  const reader = createInboxPrEvidence(deps);
  expect(await reader.refresh(completeCase)).toBe(true);
  expect(
    inspectCaseResult(completeCase, reader.snapshot(completeCase)!, [], {
      allowReady: true,
    }),
  ).toMatchObject({
    current: true,
    passed: true,
    actionable: false,
    evidence: { head },
  });
});

it('drops an invalidated closed confirmation without keeping its cooldown', async () => {
  const {
    reader,
    store,
    c,
    binding,
    inbox,
    rt,
    sessionId,
    workspaceId,
    remote,
  } = await setupRunningReadOnly();
  inbox.observePrs(rt, sessionId, [{ ...binding, state: 'closed' }]);
  const updated = store.get(c.id).case;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi
    .spyOn(github, 'readInboxPullRequestState')
    .mockImplementation(async () => {
      await gate;
      return {
        state: 'CLOSED' as const,
        url: remote.pr.url,
        number: remote.pr.number,
        head,
      };
    });
  try {
    const inflight = reader.refresh(updated);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    reader.invalidate(workspaceId);
    release();
    expect(await inflight).toBe(false);
    expect(reader.snapshot(updated)).toBeUndefined();
    expect(await reader.refresh(updated)).toBe(true);
    expect(reader.snapshot(updated)?.closed).toBe(true);
  } finally {
    release();
    read.mockRestore();
  }
});

it('clears a plan read cooldown for an explicit retry', async () => {
  const { e, c } = await setup();
  expect(await e.refresh(c)).toBe(true);
  e.invalidate();
  expect(await e.refresh(c)).toBe(false);
  e.clearCooldown(c.correlationKey);
  expect(await e.refresh(c)).toBe(true);
});
