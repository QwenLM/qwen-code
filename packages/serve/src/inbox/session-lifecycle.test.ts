/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { expect, it, vi, onTestFinished } from 'vitest';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { gh, mkColdChats, mkSum } from './inbox-fixtures.test-helper.js';
import {
  resolveInboxSession,
  type InboxLifecycleDeps,
  type InboxLifecycleRequest,
} from './session-lifecycle.js';

const pr = { url: gh(7), number: 7, source: 'create' as const };
const select = { action: 'select' } as const;
const create = { action: 'create_session' } as const;
const blocked = { kind: 'blocked' };
const reconcile = { kind: 'reconcile' };

async function setup() {
  const rows: BridgeSessionSummary[] = [];
  const f = await mkColdChats('inbox-s4-', {
    sessions: rows,
    bridge: { hasSessionOrPendingRegistration: () => false },
  });
  onTestFinished(() => rm(f.base, { recursive: true, force: true }));
  Object.assign(f.rt.env, {
    effectiveEnv: { HOME: f.base, QWEN_HOME: f.base },
  });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: f.ws, stdio: 'pipe' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/ORG/Repo.git');
  const row = (sessionId: string, opts: Partial<BridgeSessionSummary> = {}) =>
    mkSum({ sessionId, workspaceCwd: f.ws, prs: [pr], ...opts });
  const owner = vi.fn((id: string) =>
    rows.some((r) => r.sessionId === id)
      ? { kind: 'found', runtime: f.rt }
      : { kind: 'not_found' },
  );
  const registry = {
    getByWorkspaceId: vi.fn(() => f.rt),
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: owner,
  } as unknown as WorkspaceRegistry;
  const request: InboxLifecycleRequest = {
    workspaceId: f.rt.workspaceId,
    workspaceIds: [f.rt.workspaceId],
    caseId: 'C',
    decisionId: 'D',
    pr,
    session: {
      strategy: 'prefer_existing',
      allowCreate: true,
      useWorktree: true,
      archive: 'on_completion',
      archiveDelayMinutes: 30,
    },
  };
  const deps: InboxLifecycleDeps = {
    registry,
    collectPrWatches: async () => new Map(),
  };
  const run = (action: Parameters<typeof resolveInboxSession>[2] = select) =>
    resolveInboxSession(deps, request, action);
  return { ...f, git, row, rows, owner, request, deps, run };
}

it('requires authorization, trust, exact runtime and origin even for the same PR number', async () => {
  const { request, deps, run, rt } = await setup();
  request.workspaceIds = [];
  expect(await run()).toEqual(blocked);
  expect(deps.registry.getByWorkspaceId).not.toHaveBeenCalled();
  request.workspaceIds = ['missing'];
  request.workspaceId = 'missing';
  expect(await run()).toEqual(blocked);
  request.workspaceId = rt.workspaceId;
  request.workspaceIds = [rt.workspaceId];
  request.pr = { ...pr, url: gh(7).replace('org', 'other') };
  expect(await run()).toEqual(blocked);
  request.pr = pr;
  vi.mocked(deps.registry.getByWorkspaceId).mockReturnValue({
    ...rt,
    trusted: false,
  });
  expect(await run()).toEqual(blocked);
  expect(rt.bridge.listWorkspaceSessions).not.toHaveBeenCalled();
});

it('selects only a unique original developer, never a verify/review session or foreign live owner', async () => {
  const { rows, row, run, owner, rt } = await setup();
  rows.push(
    row('review', { prs: [{ ...pr, role: 'verify' }] }),
    row('review2', { prs: [{ ...pr, source: 'review' }] }),
    row('dev'),
  );
  expect(await run()).toEqual({ kind: 'reuse', sessionId: 'dev' });
  rows.push(row('other'));
  expect(await run()).toEqual(blocked);
  rows.pop();
  owner.mockReturnValue({
    kind: 'found',
    runtime: { ...rt, workspaceId: 'other' },
  });
  expect(await run()).toEqual(blocked);
});

it.each<Partial<BridgeSessionSummary>>([
  { activeWorkState: 'unknown' },
  { activeWorkState: 'unsupported' },
  { hasActivePrompt: true },
  { pendingPromptCount: 1 },
  { isWaitingForPermission: true },
  { hasRunningBackgroundTasks: true },
  { hasTurnError: true },
])('does not route around unsafe work %j', async (opts) => {
  const { rows, row, request, run } = await setup();
  rows.push(row('dev', opts));
  request.session.strategy = 'new_per_case';
  expect(await run()).toEqual(blocked);
});

it('rejects unavailable Watch/Autofix evidence, a takeover or any watch on the target', async () => {
  const { deps, run, row, rows } = await setup();
  rows.push(row('dev'));
  for (const watches of [
    undefined,
    new Map([['takeover', new Set(['github.com/org/repo#7'])]]),
    new Map([['dev', new Set(['github.com/org/repo#8'])]]),
  ]) {
    deps.collectPrWatches = async () => watches;
    expect(await run()).toEqual(blocked);
  }
});

it('denies missing capabilities, disabled creation and existing-only', async () => {
  const { request, deps, run } = await setup();
  expect(await run()).toEqual({ kind: 'create_candidate' });
  expect(await run(create)).toEqual(blocked);
  const admit = vi.fn();
  deps.admitRestricted = admit;
  expect(await run(create)).toEqual(blocked);
  request.session.allowCreate = false;
  expect(await run()).toEqual(blocked);
  request.session.allowCreate = true;
  request.session.strategy = 'existing_only';
  expect(await run()).toEqual(blocked);
  expect(admit).not.toHaveBeenCalled();
});

it('reserves once, uses a real independent checkout and binds the matching marker without dispatch', async () => {
  const { git, ws, deps, request, run, rows, row, rt, chatsDir, writeRec } =
    await setup();
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  let reserved = '';
  const bind = vi.fn(async () => true);
  deps.creationStore = {
    reserve: async (intent) => {
      if (reserved) return 'pending';
      reserved = intent.sessionId;
      return 'fresh';
    },
    bind,
  };
  request.executionModelServiceId = 'service';
  let spawns = 0;
  deps.admitRestricted = async (op) => {
    spawns++;
    expect(op).toMatchObject({
      action: 'create_session',
      sessionId: reserved,
      sessionScope: 'thread',
      cwd: ws,
      modelServiceId: 'service',
    });
    if (op.action !== 'create_session' || !op.worktree)
      throw new Error('missing isolation');
    const { slug } = op.worktree;
    const path = join(ws, '.qwen', 'worktrees', slug);
    git('worktree', 'add', '-b', slug, path, 'HEAD');
    await createWorktreeSessionMarkerExclusive(path, reserved);
    await writeWorktreeSession(join(chatsDir, `${reserved}.worktree.json`), {
      slug,
      worktreePath: path,
      worktreeBranch: slug,
      workspaceCwd: ws,
      originalCwd: ws,
      originalBranch: 'main',
      originalHeadCommit: '',
    });
    await writeRec(reserved);
    rows.push(
      row(reserved, { prs: [], worktree: { slug, path, branch: slug } }),
    );
    return { sessionId: reserved, receiptId: 'receipt' };
  };
  const results = await Promise.all([run(create), run(create)]);
  expect(results).toContainEqual({ kind: 'created', sessionId: reserved });
  expect(results).toContainEqual(reconcile);
  expect(bind).toHaveBeenCalledWith(
    {
      workspaceId: rt.workspaceId,
      caseId: 'C',
      decisionId: 'D',
      sessionId: reserved,
    },
    'receipt',
  );
  request.binding = { sessionId: reserved, createdByAgent: true };
  request.session.strategy = 'new_per_case';
  expect(await run(create)).toEqual(blocked);
  expect(await run()).toEqual({ kind: 'reuse', sessionId: reserved });
  expect(spawns).toBe(1);
  expect(rt.bridge.sendPrompt).not.toHaveBeenCalled();
});

it.each([
  'lost receipt',
  'missing worktree',
  'wrong session',
  'store failure',
  'stale runtime',
])('retains uncertain intent: %s', async (mode) => {
  const { deps, run, rows, row, rt } = await setup();
  let pending = false;
  const bind = vi.fn();
  deps.creationStore = {
    reserve: async () => {
      if (pending) return 'pending';
      pending = true;
      if (mode === 'store failure') throw new Error();
      if (mode === 'stale runtime')
        vi.mocked(deps.registry.getByWorkspaceId).mockReturnValue({ ...rt });
      return 'fresh';
    },
    bind,
  };
  let attempts = 0;
  deps.admitRestricted = async ({ sessionId }) => {
    attempts++;
    rows.push(row(sessionId, { prs: [] }));
    if (mode === 'lost receipt') throw new Error();
    return {
      sessionId: mode === 'wrong session' ? 'other' : sessionId,
      receiptId: 'r',
    };
  };
  expect(await run(create)).toEqual(reconcile);
  expect(await run(create)).toEqual(reconcile);
  expect(attempts).toBe(
    ['store failure', 'stale runtime'].includes(mode) ? 0 : 1,
  );
  expect(bind).not.toHaveBeenCalled();
});

it('discovers a cold developer and requires explicit resume with post-admission live ownership', async () => {
  const { writeRec, write, run, rows, row, deps } = await setup();
  const id = randomUUID();
  await writeRec(id);
  await write(`${id}.pr.json`, JSON.stringify({ prs: [pr] }));
  expect(await run()).toEqual(blocked);
  await write(
    `${id}.pr.json`,
    JSON.stringify({ prs: [{ ...pr, createdAt: new Date().toISOString() }] }),
  );
  expect(await run()).toEqual({ kind: 'resume_candidate', sessionId: id });
  const resume = { action: 'resume_session', targetSessionId: id } as const;
  expect(await run(resume)).toEqual(blocked);
  deps.admitRestricted = async ({ sessionId }) => ({
    sessionId,
    receiptId: 'r',
  });
  expect(await run({ ...resume, targetSessionId: 'wrong' })).toEqual(blocked);
  expect(await run(resume)).toEqual(reconcile);
  deps.admitRestricted = async ({ sessionId }) => {
    rows.push(row(id));
    return { sessionId, receiptId: 'r' };
  };
  expect(await run(resume)).toEqual({ kind: 'resumed', sessionId: id });
});

it('requires Agent provenance, verified cooldown and no undo suppression on any version', async () => {
  const { request, run, row, rows, writeRec, write } = await setup();
  const dev = randomUUID();
  await writeRec(dev);
  rows.push(row(dev, { prs: [{ ...pr, state: 'merged' }] }));
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const isAutopilotSuppressed = vi.fn(() => false);
  const archive = {
    action: 'archive_session' as const,
    targetSessionId: dev,
    verifiedAt: now - 1800000,
    eventRefs: [
      { id: 'e1', version: '1' },
      { id: 'e2', version: '2' },
    ],
    executor: { isAutopilotSuppressed },
  };
  request.binding = { sessionId: dev, createdByAgent: false };
  expect(await run(archive)).toEqual(blocked);
  request.binding.createdByAgent = true;
  expect(await run({ ...archive, verifiedAt: archive.verifiedAt + 1 })).toEqual(
    blocked,
  );
  expect(await run(archive)).toEqual({
    kind: 'archive_eligible',
    sessionId: dev,
    ownership: { developer: dev },
  });
  rows[0]!.prs = [];
  expect(await run(archive)).toEqual(blocked);
  rows[0]!.prs = [{ ...pr, state: 'merged' }];
  await write(
    `${dev}.pr.json`,
    JSON.stringify({
      prs: [{ ...pr, state: 'merged', createdAt: new Date().toISOString() }],
    }),
  );
  rows.length = 0;
  expect(await run(archive)).toEqual(blocked);
  expect(await run({ ...archive, allowTargetOffline: true })).toEqual({
    kind: 'archive_eligible',
    sessionId: dev,
    ownership: { developer: dev },
  });
  rows.push(row(dev, { prs: [{ ...pr, state: 'merged' }] }));
  isAutopilotSuppressed.mockReturnValueOnce(false).mockReturnValueOnce(true);
  expect(await run(archive)).toEqual(blocked);
  expect(isAutopilotSuppressed).toHaveBeenLastCalledWith({
    workspaceId: request.workspaceId,
    sessionId: dev,
    eventId: 'e2',
    eventVersion: '2',
  });
});

it('blocks a verify-role session bound as the selected target', async () => {
  const { request, run, row, rows, writeRec } = await setup();
  const review = randomUUID();
  const dev = randomUUID();
  await writeRec(review);
  await writeRec(dev);
  rows.push(row(review, { prs: [{ ...pr, role: 'verify' }] }), row(dev));
  request.binding = { sessionId: review, createdByAgent: true };
  expect(await run()).toEqual(blocked);
});

it('blocks an agent target without its own PR binding even with a valid developer', async () => {
  const { request, run, row, rows, writeRec } = await setup();
  const dev = randomUUID();
  const target = randomUUID();
  await writeRec(dev);
  await writeRec(target);
  rows.push(
    row(dev, { prs: [{ ...pr, state: 'merged' }] }),
    row(target, { prs: [] }),
  );
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  request.binding = { sessionId: target, createdByAgent: true };
  expect(
    await run({
      action: 'archive_session',
      targetSessionId: target,
      verifiedAt: now - 1800000,
      eventRefs: [{ id: 'e1', version: '1' }],
      executor: { isAutopilotSuppressed: () => false },
    }),
  ).toEqual(blocked);
});

it('blocks archive when the tracked PR is rebound to another developer during close', async () => {
  const { request, run, row, rows, writeRec, write, chatsDir } = await setup();
  const dev = randomUUID();
  const target = randomUUID();
  const other = randomUUID();
  const head = 'a'.repeat(40);
  const devBinding = {
    ...pr,
    state: 'open' as const,
    activity: { observedAt: new Date().toISOString(), headSha: head },
  };
  const targetBinding = {
    url: gh(8),
    number: 8,
    source: 'create' as const,
    state: 'merged' as const,
  };
  const sidecar = (binding: object) =>
    JSON.stringify({
      prs: [{ ...binding, createdAt: new Date().toISOString() }],
    });
  await writeRec(dev);
  await writeRec(target);
  await writeRec(other);
  rows.push(
    row(dev, { prs: [devBinding] }),
    row(target, { prs: [targetBinding] }),
  );
  await write(`${dev}.pr.json`, sidecar(devBinding));
  await write(`${target}.pr.json`, sidecar(targetBinding));
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const archive = {
    action: 'archive_session' as const,
    targetSessionId: target,
    verifiedAt: now - 1800000,
    eventRefs: [{ id: 'e1', version: '1' }],
    executor: { isAutopilotSuppressed: () => false },
  };
  request.binding = { sessionId: target, createdByAgent: true };
  const eligible = await run(archive);
  expect(eligible).toEqual({
    kind: 'archive_eligible',
    sessionId: target,
    ownership: { developer: dev, head },
  });
  rows.length = 0;
  const post = {
    ...archive,
    allowTargetOffline: true,
    ownership: { developer: dev, head },
  };
  expect(await run(post)).toEqual(eligible);
  await rm(join(chatsDir, `${dev}.pr.json`));
  await write(`${other}.pr.json`, sidecar(devBinding));
  expect(await run(post)).toEqual(blocked);
});

it('verifies the pre-close developer PR binding and head before allowing an offline target', async () => {
  const { request, run, row, rows, writeRec, write, chatsDir } = await setup();
  const dev = randomUUID();
  const head = 'a'.repeat(40);
  const binding = {
    ...pr,
    state: 'merged' as const,
    activity: {
      observedAt: new Date().toISOString(),
      headSha: head,
    },
  };
  const sidecar = (value: typeof binding) =>
    JSON.stringify({
      prs: [{ ...value, createdAt: new Date().toISOString() }],
    });
  await writeRec(dev);
  rows.push(row(dev, { prs: [binding] }));
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const archive = {
    action: 'archive_session' as const,
    targetSessionId: dev,
    verifiedAt: now - 1800000,
    eventRefs: [{ id: 'e1', version: '1' }],
    executor: { isAutopilotSuppressed: () => false },
  };
  request.binding = { sessionId: dev, createdByAgent: true };
  const eligible = await run(archive);
  expect(eligible).toEqual({
    kind: 'archive_eligible',
    sessionId: dev,
    ownership: { developer: dev, head },
  });
  await write(`${dev}.pr.json`, sidecar(binding));
  rows.length = 0;
  const post = {
    ...archive,
    allowTargetOffline: true,
    ownership: { developer: dev, head },
  };
  expect(await run(post)).toEqual(eligible);
  await write(
    `${dev}.pr.json`,
    sidecar({
      ...binding,
      activity: {
        observedAt: new Date().toISOString(),
        headSha: 'b'.repeat(40),
      },
    }),
  );
  expect(await run(post)).toEqual(blocked);
  await rm(join(chatsDir, `${dev}.pr.json`));
  expect(await run(post)).toEqual(blocked);
  const other = randomUUID();
  await writeRec(other);
  await write(`${other}.pr.json`, sidecar(binding));
  expect(await run(post)).toEqual(blocked);
});
