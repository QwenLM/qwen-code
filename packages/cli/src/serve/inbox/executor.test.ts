/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxActionExecutor,
  InboxExecutionError,
  type InboxActionCandidate,
  type InboxExecutorDeps,
} from './executor.js';

interface FakeRuntime {
  workspaceId: string;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCandidate(
  overrides: Partial<InboxActionCandidate> = {},
): InboxActionCandidate {
  const kind = overrides.kind ?? 'archive_session';
  return {
    actionId: 'action-1',
    kind,
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    eventId: 'evt-1',
    eventVersion: 'ver-1',
    title: kind === 'archive_session' ? 'Archive session' : 'Run playbook',
    reason: 'Session completed cleanly',
    issuedAt: 10_000,
    ...(kind === 'dispatch_playbook'
      ? { playbookId: 'pb-fix-ci', promptText: 'Check CI logs and fix tests.' }
      : {}),
    ...overrides,
  };
}

function makeDeps(overrides: Partial<InboxExecutorDeps<FakeRuntime>> = {}) {
  const runtimes = new Map<string, FakeRuntime>([
    ['ws-1', { workspaceId: 'ws-1' }],
    ['ws-2', { workspaceId: 'ws-2' }],
  ]);
  const deps: InboxExecutorDeps<FakeRuntime> = {
    getTrustedRuntime: vi.fn((workspaceId: string) =>
      runtimes.get(workspaceId),
    ),
    isEventVersionCurrent: vi.fn(() => true),
    isSessionIdle: vi.fn(async () => true),
    hasActivePrWatch: vi.fn(async () => false),
    archiveSession: vi.fn(async () => ({ ok: true as const })),
    unarchiveSession: vi.fn(async () => ({ ok: true as const })),
    dispatchPrompt: vi.fn(async () => ({ ok: true as const })),
    now: () => 10_000,
    ...overrides,
  };
  return { deps, runtimes };
}

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-executor-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createInboxActionExecutor', () => {
  it('rejects unconfirmed, empty, malformed, and oversized batches without consuming candidates', async () => {
    const { deps } = makeDeps();
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([makeCandidate({ actionId: 'a1' })]);

    await expect(
      executor.execute({ actionIds: ['a1'], confirmed: false }),
    ).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 400,
    });
    await expect(
      executor.execute({ actionIds: [], confirmed: true }),
    ).rejects.toBeInstanceOf(InboxExecutionError);
    await expect(
      executor.execute({
        actionIds: Array.from({ length: 101 }, (_, i) => `a-${i}`),
        confirmed: true,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      executor.execute({ actionIds: ['   '], confirmed: true }),
    ).rejects.toMatchObject({ status: 400 });

    expect(deps.archiveSession).not.toHaveBeenCalled();

    // Candidates were not consumed by rejected requests; dedup preserves request order.
    executor.registerCandidates([
      makeCandidate({ actionId: 'a2', sessionId: 'sess-2' }),
    ]);
    const entries = await executor.execute({
      actionIds: ['a2', 'a1', 'a2', 'a1'],
      confirmed: true,
    });
    expect(entries.map((e) => [e.actionId, e.status, e.canUndo])).toEqual([
      ['a2', 'succeeded', true],
      ['a1', 'succeeded', true],
    ]);
    expect(deps.archiveSession).toHaveBeenCalledTimes(2);
  });

  it('validates candidates atomically and isolates stored fields from caller mutation or client payload forgery', async () => {
    const { deps } = makeDeps();
    const executor = createInboxActionExecutor(deps);

    const invalidCases: Array<Partial<InboxActionCandidate>> = [
      { actionId: '' },
      { kind: 'delete_session' as InboxActionCandidate['kind'] },
      { workspaceId: '   ' },
      { workspaceId: 'ws\0evil' },
      { sessionId: '' },
      { sessionId: 'sess\0evil' },
      { eventId: '' },
      { eventVersion: '' },
      { issuedAt: -1 },
      { issuedAt: Number.NaN },
      { kind: 'dispatch_playbook', promptText: undefined },
      { kind: 'dispatch_playbook', promptText: '   ' },
    ];
    for (const bad of invalidCases) {
      expect(() =>
        executor.registerCandidates([
          makeCandidate({ actionId: 'good-in-bad-batch' }),
          makeCandidate({ actionId: 'bad', ...bad }),
        ]),
      ).toThrow(InboxExecutionError);
    }

    // Atomic validation: valid sibling in a rejected registerCandidates call was not registered.
    const [unregistered] = await executor.execute({
      actionIds: ['good-in-bad-batch'],
      confirmed: true,
    });
    expect(unregistered.status).toBe('skipped_stale');

    const candidate = makeCandidate({
      actionId: 'pb-1',
      kind: 'dispatch_playbook',
      promptText: 'Original canonical prompt',
    });
    executor.registerCandidates([candidate]);
    candidate.promptText = 'Mutated prompt';
    candidate.workspaceId = 'ws-2';
    candidate.sessionId = 'sess-evil';

    const forgedRequest = {
      actionIds: ['pb-1'],
      confirmed: true,
      promptText: 'Client-injected prompt',
      workspaceId: 'ws-2',
      sessionId: 'sess-evil',
      kind: 'archive_session',
    };
    const [result] = await executor.execute(forgedRequest);
    expect(result.status).toBe('succeeded');
    expect(result.kind).toBe('dispatch_playbook');
    expect(result.workspaceId).toBe('ws-1');
    expect(result.sessionId).toBe('sess-1');
    expect(deps.dispatchPrompt).toHaveBeenCalledWith(
      { workspaceId: 'ws-1' },
      'sess-1',
      'Original canonical prompt',
      expect.stringMatching(/^inbox:[a-f0-9]{64}$/),
    );
  });

  it('returns skipped_stale for forged, expired, evicted, and replayed actionIds without aborting siblings', async () => {
    let clock = 10_000;
    const { deps } = makeDeps({
      now: () => clock,
      candidateTtlMs: 5_000,
      maxCandidates: 2,
    });
    const executor = createInboxActionExecutor(deps);

    executor.registerCandidates([
      makeCandidate({ actionId: 'oldest', sessionId: 's1', issuedAt: 10_000 }),
      makeCandidate({ actionId: 'mid', sessionId: 's2', issuedAt: 10_100 }),
      makeCandidate({ actionId: 'newest', sessionId: 's3', issuedAt: 10_101 }),
    ]);

    // 'oldest' was evicted by maxCandidates=2; at 15_100, 'mid' hits exact TTL (5_000) while 'newest' is TTL - 1 (4_999).
    clock = 15_100;
    const results = await executor.execute({
      actionIds: ['forged-id', 'oldest', 'mid', 'newest'],
      confirmed: true,
    });

    expect(results.map((r) => [r.actionId, r.status, r.canUndo])).toEqual([
      ['forged-id', 'skipped_stale', false],
      ['oldest', 'skipped_stale', false],
      ['mid', 'skipped_stale', false],
      ['newest', 'succeeded', true],
    ]);
    expect(results[0].detail).toBe('Action expired or already executed');
    expect(results[2].detail).toBe('Action expired or already executed');

    // Replaying 'newest' returns skipped_stale and never re-invokes archiveSession.
    const [replay] = await executor.execute({
      actionIds: ['newest'],
      confirmed: true,
    });
    expect(replay.status).toBe('skipped_stale');
    expect(replay.detail).toBe('Action expired or already executed');
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
  });

  it('enforces per-event optimistic lock without blocking sibling actions in the same batch', async () => {
    const versions = new Map<string, string>([
      ['evt-1', 'ver-2'],
      ['evt-2', 'ver-1'],
    ]);
    const { deps } = makeDeps({
      isEventVersionCurrent: vi.fn(
        (eventId, eventVersion) => versions.get(eventId) === eventVersion,
      ),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'a1',
        sessionId: 'sess-1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
      makeCandidate({
        actionId: 'a2',
        sessionId: 'sess-2',
        eventId: 'evt-2',
        eventVersion: 'ver-1',
      }),
    ]);

    const results = await executor.execute({
      actionIds: ['a1', 'a2'],
      confirmed: true,
    });

    expect(results.map((r) => r.status)).toEqual([
      'skipped_stale',
      'succeeded',
    ]);
    expect(results[0].detail).toBe('Event changed since planning');
    expect(results[0].canUndo).toBe(false);
    expect(results[1].canUndo).toBe(true);
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
    expect(deps.archiveSession).toHaveBeenCalledWith(
      { workspaceId: 'ws-1' },
      'sess-2',
    );
  });

  it('fails closed on untrusted workspace, non-idle session, and active or unreadable PR watch', async () => {
    const idleBySession = new Map<string, boolean>([
      ['sess-busy', false],
      ['sess-watch-true', true],
      ['sess-watch-undef', true],
      ['sess-watch-throw', true],
      ['sess-archive', true],
    ]);
    const watchBySession = new Map<string, boolean | undefined>([
      ['sess-watch-true', true],
      ['sess-watch-undef', undefined],
    ]);
    const { deps } = makeDeps({
      isSessionIdle: vi.fn(async (_rt, sid) => idleBySession.get(sid) ?? true),
      hasActivePrWatch: vi.fn(async (_rt, sid) => {
        if (sid === 'sess-watch-throw') throw new Error('gh probe failed');
        return watchBySession.get(sid);
      }),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'untrusted',
        workspaceId: 'ws-untrusted',
        sessionId: 'sess-u',
      }),
      makeCandidate({
        actionId: 'busy',
        sessionId: 'sess-busy',
      }),
      makeCandidate({
        actionId: 'watch-true',
        kind: 'dispatch_playbook',
        sessionId: 'sess-watch-true',
      }),
      makeCandidate({
        actionId: 'watch-undef',
        kind: 'dispatch_playbook',
        sessionId: 'sess-watch-undef',
      }),
      makeCandidate({
        actionId: 'watch-throw',
        kind: 'dispatch_playbook',
        sessionId: 'sess-watch-throw',
      }),
      makeCandidate({
        actionId: 'archive-ok',
        kind: 'archive_session',
        sessionId: 'sess-archive',
      }),
    ]);

    const results = await executor.execute({
      actionIds: [
        'untrusted',
        'busy',
        'watch-true',
        'watch-undef',
        'watch-throw',
        'archive-ok',
      ],
      confirmed: true,
    });

    expect(
      results.map((r) => ({
        actionId: r.actionId,
        status: r.status,
        detail: r.detail,
        canUndo: r.canUndo,
      })),
    ).toEqual([
      {
        actionId: 'untrusted',
        status: 'failed',
        detail: 'Workspace unavailable or untrusted',
        canUndo: false,
      },
      {
        actionId: 'busy',
        status: 'skipped_busy',
        detail: 'Session is no longer idle',
        canUndo: false,
      },
      {
        actionId: 'watch-true',
        status: 'skipped_watching',
        detail: 'Active PR watch owns this session',
        canUndo: false,
      },
      {
        actionId: 'watch-undef',
        status: 'skipped_watching',
        detail: 'PR watch status unavailable',
        canUndo: false,
      },
      {
        actionId: 'watch-throw',
        status: 'skipped_watching',
        detail: 'PR watch status unavailable',
        canUndo: false,
      },
      {
        actionId: 'archive-ok',
        status: 'succeeded',
        detail: undefined,
        canUndo: true,
      },
    ]);
    expect(deps.dispatchPrompt).not.toHaveBeenCalled();
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
    // archive_session must not invoke hasActivePrWatch.
    expect(deps.hasActivePrWatch).not.toHaveBeenCalledWith(
      expect.anything(),
      'sess-archive',
    );
  });

  it('rejects overlapping execution on the same (workspaceId, sessionId) without blocking unrelated sessions', async () => {
    const gate = deferred<{ ok: true }>();
    const started = deferred<void>();
    const { deps } = makeDeps({
      dispatchPrompt: vi.fn(async (rt, sessionId) => {
        if (rt.workspaceId === 'ws-1' && sessionId === 'sess-1') {
          started.resolve();
          return gate.promise;
        }
        return { ok: true as const };
      }),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'prior-archive',
        kind: 'archive_session',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
    ]);
    const [priorArchive] = await executor.execute({
      actionIds: ['prior-archive'],
      confirmed: true,
    });
    executor.registerCandidates([
      makeCandidate({
        actionId: 'a1',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
      makeCandidate({
        actionId: 'a2',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
      makeCandidate({
        actionId: 'a3',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-2',
      }),
      makeCandidate({
        actionId: 'a4',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-2',
        sessionId: 'sess-1',
      }),
    ]);

    const first = executor.execute({ actionIds: ['a1'], confirmed: true });
    await started.promise;

    // Conflicting execute returns skipped_busy and conflicting undo rejects with 409 while unrelated targets proceed.
    const [conflict] = await executor.execute({
      actionIds: ['a2'],
      confirmed: true,
    });
    expect(conflict.status).toBe('skipped_busy');
    await expect(executor.undo(priorArchive.executionId)).rejects.toMatchObject(
      { name: 'InboxExecutionError', status: 409 },
    );

    const [otherSession, otherWorkspace] = await executor.execute({
      actionIds: ['a3', 'a4'],
      confirmed: true,
    });
    expect(otherSession.status).toBe('succeeded');
    expect(otherWorkspace.status).toBe('succeeded');

    gate.resolve({ ok: true });
    const [firstResult] = await first;
    expect(firstResult.status).toBe('succeeded');

    // Same-batch collision on the same (workspaceId, sessionId) rejects only the second colliding item.
    executor.registerCandidates([
      makeCandidate({
        actionId: 'b1',
        kind: 'archive_session',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
      makeCandidate({
        actionId: 'b2',
        kind: 'archive_session',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
      makeCandidate({
        actionId: 'b3',
        kind: 'archive_session',
        workspaceId: 'ws-1',
        sessionId: 'sess-2',
      }),
    ]);
    const batchResults = await executor.execute({
      actionIds: ['b1', 'b2', 'b3'],
      confirmed: true,
    });
    expect(batchResults.map((r) => [r.actionId, r.status])).toEqual([
      ['b1', 'succeeded'],
      ['b2', 'skipped_busy'],
      ['b3', 'succeeded'],
    ]);
  });

  it('computes deterministic idempotencyKey and sanitizes failure details without leaking stack traces', async () => {
    const dispatchKeys: string[] = [];
    const { deps } = makeDeps({
      dispatchPrompt: vi.fn(async (_rt, sid, _prompt, key) => {
        dispatchKeys.push(key);
        if (sid === 'sess-reason') {
          return {
            ok: false as const,
            reason: `\u001b[31mBad\u0007 ${'X'.repeat(250)}\n    at internalHandler (/secret/path/file.ts:42:10)`,
          };
        }
        if (sid === 'sess-throw') {
          throw new Error(
            'Bearer sk-secret-token\n    at secretFn (/internal/stack.ts:9:3)',
          );
        }
        return { ok: true as const };
      }),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'pb-with-id',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
        playbookId: 'pb-ci',
        promptText: 'Fix CI',
      }),
      makeCandidate({
        actionId: 'pb-no-id',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-2',
        eventId: 'evt-2',
        eventVersion: 'ver-2',
        playbookId: undefined,
        promptText: 'Inspect',
      }),
      makeCandidate({
        actionId: 'pb-reason',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-reason',
        promptText: 'Check',
      }),
      makeCandidate({
        actionId: 'pb-throw',
        kind: 'dispatch_playbook',
        workspaceId: 'ws-1',
        sessionId: 'sess-throw',
        promptText: 'Check',
      }),
    ]);

    const results = await executor.execute({
      actionIds: ['pb-with-id', 'pb-no-id', 'pb-reason', 'pb-throw'],
      confirmed: true,
    });

    const expectedKey1 =
      'inbox:' +
      createHash('sha256')
        .update(JSON.stringify(['ws-1', 'sess-1', 'evt-1', 'ver-1', 'pb-ci']))
        .digest('hex');
    const expectedKey2 =
      'inbox:' +
      createHash('sha256')
        .update(JSON.stringify(['ws-1', 'sess-2', 'evt-2', 'ver-2', '']))
        .digest('hex');
    expect(dispatchKeys[0]).toBe(expectedKey1);
    expect(dispatchKeys[1]).toBe(expectedKey2);
    expect(results[0].canUndo).toBe(false);

    expect(results[2].status).toBe('failed');
    expect(results[2].detail).toBeDefined();
    expect(results[2].detail!.length).toBeLessThanOrEqual(200);
    expect(results[2].detail).not.toContain('/secret/path');
    expect(results[2].detail).not.toMatch(/\p{Cc}/u);

    expect(results[3].status).toBe('failed');
    expect(results[3].detail).toBe('Failed to dispatch playbook prompt');
    expect(results[3].detail).not.toContain('sk-secret-token');
    expect(results[3].detail).not.toContain('/internal/stack.ts');
  });

  it('fails closed without leaking thrown probe or archive/unarchive errors', async () => {
    const { deps } = makeDeps({
      isEventVersionCurrent: vi.fn((eventId) => {
        if (eventId === 'evt-ver-throw') throw new Error('internal-secret-ver');
        return true;
      }),
      isSessionIdle: vi.fn(async (_rt, sid) => {
        if (sid === 'sess-idle-throw') throw new Error('internal-secret-idle');
        return true;
      }),
      archiveSession: vi.fn(async (_rt, sid) => {
        if (sid === 'sess-arch-throw') throw new Error('internal-secret-arch');
        return { ok: true as const };
      }),
      unarchiveSession: vi.fn(async () => {
        throw new Error('internal-secret-unarch');
      }),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'ver-throw',
        sessionId: 's1',
        eventId: 'evt-ver-throw',
      }),
      makeCandidate({ actionId: 'idle-throw', sessionId: 'sess-idle-throw' }),
      makeCandidate({ actionId: 'arch-throw', sessionId: 'sess-arch-throw' }),
      makeCandidate({ actionId: 'arch-ok', sessionId: 'sess-ok' }),
    ]);

    const results = await executor.execute({
      actionIds: ['ver-throw', 'idle-throw', 'arch-throw', 'arch-ok'],
      confirmed: true,
    });
    expect(results.map((r) => [r.actionId, r.status, r.detail])).toEqual([
      ['ver-throw', 'skipped_stale', 'Event changed since planning'],
      ['idle-throw', 'failed', 'Failed to verify session state'],
      ['arch-throw', 'failed', 'Failed to archive session'],
      ['arch-ok', 'succeeded', undefined],
    ]);
    for (const r of results) {
      expect(r.detail ?? '').not.toContain('internal-secret');
    }

    await expect(executor.undo(results[2].executionId)).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 409,
    });
    await expect(executor.undo(results[3].executionId)).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 502,
      message: 'Failed to unarchive session',
    });
    expect(executor.listAudit()[0].canUndo).toBe(true);
  });

  it('supports undo for succeeded archive_session and guards against invalid, double, and concurrent undo', async () => {
    let clock = 20_000;
    const unarchiveGate = deferred<{ ok: true }>();
    const unarchiveStarted = deferred<void>();
    const { deps } = makeDeps({
      now: () => clock,
      unarchiveSession: vi.fn(async () => {
        unarchiveStarted.resolve();
        return unarchiveGate.promise;
      }),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([
      makeCandidate({
        actionId: 'arch-1',
        kind: 'archive_session',
        sessionId: 'sess-1',
        issuedAt: 20_000,
      }),
      makeCandidate({
        actionId: 'pb-1',
        kind: 'dispatch_playbook',
        sessionId: 'sess-2',
        issuedAt: 20_000,
      }),
    ]);

    const [archived, dispatched] = await executor.execute({
      actionIds: ['arch-1', 'pb-1'],
      confirmed: true,
    });
    expect(archived.canUndo).toBe(true);
    expect(dispatched.canUndo).toBe(false);

    await expect(executor.undo('missing-id')).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 404,
    });
    await expect(executor.undo(dispatched.executionId)).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 400,
    });

    clock = 25_000;
    const firstUndo = executor.undo(archived.executionId);
    await unarchiveStarted.promise;

    // Concurrent double-undo on the same executionId is rejected immediately.
    await expect(executor.undo(archived.executionId)).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 409,
    });

    // Execution targeting the same session while undo is in flight yields skipped_busy.
    executor.registerCandidates([
      makeCandidate({
        actionId: 'arch-during-undo',
        kind: 'archive_session',
        sessionId: 'sess-1',
        issuedAt: 25_000,
      }),
    ]);
    const [duringUndo] = await executor.execute({
      actionIds: ['arch-during-undo'],
      confirmed: true,
    });
    expect(duringUndo.status).toBe('skipped_busy');

    unarchiveGate.resolve({ ok: true });
    const undone = await firstUndo;
    expect(undone.status).toBe('undone');
    expect(undone.canUndo).toBe(false);
    expect(undone.undoneAt).toBe(25_000);
    expect(deps.unarchiveSession).toHaveBeenCalledTimes(1);

    // Second undo after completion is rejected.
    await expect(executor.undo(archived.executionId)).rejects.toMatchObject({
      name: 'InboxExecutionError',
      status: 409,
    });
    expect(deps.unarchiveSession).toHaveBeenCalledTimes(1);
  });

  it('keeps archive entry undoable when unarchive fails or workspace is temporarily untrusted', async () => {
    const { deps, runtimes } = makeDeps({
      unarchiveSession: vi.fn(async () => ({
        ok: false as const,
        reason: 'Bridge temporarily unavailable',
      })),
    });
    const executor = createInboxActionExecutor(deps);
    executor.registerCandidates([makeCandidate({ actionId: 'arch-1' })]);
    const [archived] = await executor.execute({
      actionIds: ['arch-1'],
      confirmed: true,
    });

    await expect(executor.undo(archived.executionId)).rejects.toMatchObject({
      status: 409,
      message: 'Bridge temporarily unavailable',
    });
    expect(executor.listAudit()[0].status).toBe('succeeded');
    expect(executor.listAudit()[0].canUndo).toBe(true);

    runtimes.delete('ws-1');
    await expect(executor.undo(archived.executionId)).rejects.toMatchObject({
      status: 403,
    });
    expect(executor.listAudit()[0].canUndo).toBe(true);
  });

  it('persists audit ledger atomically with 0600, restores across restarts, and resists corruption or unsafe files', async () => {
    const dir = createTempDir();
    const auditFilePath = join(dir, 'nested', 'inbox-audit.json');
    let clock = 50_000;
    const { deps } = makeDeps({
      auditFilePath,
      now: () => clock,
      maxAuditEntries: 3,
    });

    const first = createInboxActionExecutor(deps);
    first.registerCandidates([
      makeCandidate({ actionId: 'a1', sessionId: 's1', issuedAt: 50_000 }),
      makeCandidate({ actionId: 'a2', sessionId: 's2', issuedAt: 50_000 }),
    ]);
    const [e1] = await first.execute({ actionIds: ['a1'], confirmed: true });
    clock = 51_000;
    const [e2] = await first.execute({ actionIds: ['a2'], confirmed: true });

    if (process.platform !== 'win32') {
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);
    }

    // listAudit is newest-first and returns immutable shallow copies.
    const listed = first.listAudit();
    expect(listed.map((e) => e.executionId)).toEqual([
      e2.executionId,
      e1.executionId,
    ]);
    listed[0].status = 'failed';
    listed.pop();
    expect(first.listAudit()).toHaveLength(2);
    expect(first.listAudit()[0].status).toBe('succeeded');

    // Restart restores ledger and allows undo of prior archive_session.
    clock = 52_000;
    const restored = createInboxActionExecutor(deps);
    expect(restored.listAudit().map((e) => e.executionId)).toEqual([
      e2.executionId,
      e1.executionId,
    ]);
    const undone = await restored.undo(e1.executionId);
    expect(undone.status).toBe('undone');
    expect(undone.canUndo).toBe(false);

    // Third instance observes persisted undone status and rejects re-undo.
    const afterUndo = createInboxActionExecutor(deps);
    const persistedE1 = afterUndo
      .listAudit()
      .find((e) => e.executionId === e1.executionId);
    expect(persistedE1?.status).toBe('undone');
    expect(persistedE1?.canUndo).toBe(false);
    expect(persistedE1?.undoneAt).toBe(52_000);
    await expect(afterUndo.undo(e1.executionId)).rejects.toMatchObject({
      status: 409,
    });

    // Bounded audit ledger drops oldest beyond maxAuditEntries (3).
    afterUndo.registerCandidates([
      makeCandidate({ actionId: 'a3', sessionId: 's3', issuedAt: 52_000 }),
      makeCandidate({ actionId: 'a4', sessionId: 's4', issuedAt: 52_000 }),
    ]);
    await afterUndo.execute({ actionIds: ['a3'], confirmed: true });
    await afterUndo.execute({ actionIds: ['a4'], confirmed: true });
    expect(afterUndo.listAudit().map((e) => e.actionId)).toEqual([
      'a4',
      'a3',
      'a2',
    ]);

    // Corruption resilience: malformed JSON, oversized file, and tampered schema fail closed to empty ledger.
    writeFileSync(auditFilePath, '{not-json', { mode: 0o600 });
    expect(createInboxActionExecutor(deps).listAudit()).toEqual([]);

    writeFileSync(auditFilePath, ' '.repeat(1024 * 1024 + 1), { mode: 0o600 });
    expect(createInboxActionExecutor(deps).listAudit()).toEqual([]);

    writeFileSync(
      auditFilePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            executionId: 'bad-1',
            actionId: 'a1',
            kind: 'dispatch_playbook',
            workspaceId: 'ws-1',
            sessionId: 's1',
            eventId: 'e1',
            eventVersion: 'v1',
            title: 'Tampered',
            status: 'succeeded',
            executedAt: 1000,
            canUndo: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(createInboxActionExecutor(deps).listAudit()).toEqual([]);

    if (process.platform !== 'win32') {
      // Over-permissive 0o644 file is refused on restore and healed to 0o600 on write.
      writeFileSync(
        auditFilePath,
        JSON.stringify({ version: 1, entries: [e2] }),
        { mode: 0o600 },
      );
      chmodSync(auditFilePath, 0o644);
      const fromPermissive = createInboxActionExecutor(deps);
      expect(fromPermissive.listAudit()).toEqual([]);
      fromPermissive.registerCandidates([
        makeCandidate({ actionId: 'heal', sessionId: 's5', issuedAt: 52_000 }),
      ]);
      await fromPermissive.execute({ actionIds: ['heal'], confirmed: true });
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);

      // Symlink at auditFilePath is refused on restore and atomically replaced without touching target.
      const decoy = join(dir, 'decoy.txt');
      writeFileSync(decoy, 'do-not-touch', { mode: 0o600 });
      rmSync(auditFilePath, { force: true });
      symlinkSync(decoy, auditFilePath);

      const fromSymlink = createInboxActionExecutor(deps);
      expect(fromSymlink.listAudit()).toEqual([]);
      fromSymlink.registerCandidates([
        makeCandidate({
          actionId: 'replace-link',
          sessionId: 's6',
          issuedAt: 52_000,
        }),
      ]);
      await fromSymlink.execute({
        actionIds: ['replace-link'],
        confirmed: true,
      });
      expect(lstatSync(auditFilePath).isSymbolicLink()).toBe(false);
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(decoy, 'utf8')).toBe('do-not-touch');
    }
  });
});
