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
  const receipt = { id: 'r', turnId: 'turn', sessionId };
  const running = store.acknowledge(c.id, key, receipt);
  expect(e.result(workspaceId, receipt)).toBeUndefined();
  const ledger = runWithWorkspaceRuntimeStorage(rt, () =>
    createWorkspaceRuntimeSessionService(rt).getPromptLedgerPath(sessionId),
  );
  const terminal = (promptId: string, terminal: string) =>
    writeFile(
      ledger,
      JSON.stringify({ v: 1, promptId, terminal, at: Date.now() }) + '\n',
    );
  for (const [id, state] of [
    ['other', 'completed'],
    ['turn', 'error'],
  ] as const) {
    await terminal(id, state);
    expect(await e.refresh(running)).toBe(false);
  }
  expect(
    (await readFile(join(ws, 'calls'), 'utf8')).match(/query=/g),
  ).toHaveLength(2);
  await terminal('turn', 'completed');
  await writeFile(
    ledger,
    JSON.stringify({
      v: 1,
      promptId: 'turn',
      state: 'in_flight',
      at: Date.now(),
    }) + '\n',
    { flag: 'a' },
  );
  expect(await e.refresh(running)).toBe(false);
  await terminal('turn', 'completed');
  remote.check.conclusion = remote.rollup.state = 'SUCCESS';
  remote.pr.mergeStateStatus = 'CLEAN';
  remote.pr.reviewDecision = 'APPROVED';
  remote.threads.nodes[0]!.isResolved = true;
  remote.threads.nodes[0]!.id = 'replacement';
  await respond();
  const restarted = createInboxPrEvidence(deps);
  expect(await restarted.refresh(running)).toBe(false);
  remote.threads.nodes[0]!.id = 'thread';
  await respond();
  expect(await e.refresh(running)).toBe(true);
  expect(e.result(workspaceId, { ...receipt, id: 'other' })).toBeUndefined();
  expect(
    e.result(workspaceId, { ...receipt, turnId: 'other' }),
  ).toBeUndefined();
  expect(
    inspectCaseResult(running, e.result(workspaceId, receipt)!, ['thread'])
      ?.passed,
  ).toBe(true);
  expect(e.snapshot(running)).toEqual(e.result(workspaceId, receipt));
  await terminal('turn', 'cancelled');
  expect(e.result(workspaceId, receipt)).toBeUndefined();
});
