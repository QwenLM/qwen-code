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
import { deferred } from './inbox-fixtures.test-helper.js';

interface FakeRt {
  workspaceId: string;
}

const c = (
  actionId = 'action-1',
  sessionId = 'sess-1',
  o: Partial<InboxActionCandidate> = {},
): InboxActionCandidate => {
  const kind = o.kind ?? 'archive_session';
  const pbX =
    kind === 'dispatch_playbook'
      ? { playbookId: 'pb-fix-ci', promptText: 'Check CI logs and fix tests.' }
      : {};
  return {
    actionId,
    kind,
    workspaceId: 'ws-1',
    sessionId,
    eventId: 'evt-1',
    eventVersion: 'ver-1',
    title: kind === 'archive_session' ? 'Archive session' : 'Run playbook',
    reason: 'Session completed cleanly',
    issuedAt: 10_000,
    ...pbX,
    ...o,
  };
};
const pb = (
  id: string,
  sid = 'sess-1',
  o: Partial<InboxActionCandidate> = {},
) => c(id, sid, { kind: 'dispatch_playbook', ...o });

function mkDeps(o: Partial<InboxExecutorDeps<FakeRt>> = {}) {
  const rts = new Map<string, FakeRt>([
    ['ws-1', { workspaceId: 'ws-1' }],
    ['ws-2', { workspaceId: 'ws-2' }],
  ]);
  const deps: InboxExecutorDeps<FakeRt> = {
    getTrustedRuntime: vi.fn((id: string) => rts.get(id)),
    isEventVersionCurrent: vi.fn(() => true),
    isSessionIdle: vi.fn(async () => true),
    hasActivePrWatch: vi.fn(async () => false),
    archiveSession: vi.fn(async () => ({ ok: true as const })),
    unarchiveSession: vi.fn(async () => ({ ok: true as const })),
    dispatchPrompt: vi.fn(async () => ({ ok: true as const })),
    now: () => 10_000,
    ...o,
  };
  return { deps, rts };
}

type Exec = ReturnType<typeof createInboxActionExecutor<FakeRt>>;
const run = (ex: Exec, actionIds: string[], confirmed = true) =>
  ex.execute({ actionIds, confirmed });
const reg = (ex: Exec, ...items: InboxActionCandidate[]) =>
  ex.registerCandidates(items);
const err = (p: Promise<unknown>, status: number, message?: string) =>
  expect(p).rejects.toMatchObject({
    name: 'InboxExecutionError',
    status,
    ...(message ? { message } : {}),
  });
const rows = (res: Awaited<ReturnType<Exec['execute']>>) =>
  res.map((r) => [r.actionId, r.status, r.detail, r.canUndo]);

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'inbox-executor-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('createInboxActionExecutor', () => {
  it('rejects unconfirmed, empty, malformed, and oversized batches without consuming candidates', async () => {
    const { deps } = mkDeps();
    const ex = createInboxActionExecutor(deps);
    reg(ex, c('a1'));
    const over = Array.from({ length: 101 }, (_, i) => `a-${i}`);
    for (const [ids, ok] of [
      [['a1'], false],
      [[], true],
      [over, true],
      [['   '], true],
    ] as Array<[string[], boolean]>) {
      await err(run(ex, ids, ok), 400);
    }
    expect(deps.archiveSession).not.toHaveBeenCalled();

    reg(ex, c('a2', 'sess-2'));
    expect(rows(await run(ex, ['a2', 'a1', 'a2', 'a1']))).toEqual([
      ['a2', 'succeeded', undefined, true],
      ['a1', 'succeeded', undefined, true],
    ]);
    expect(deps.archiveSession).toHaveBeenCalledTimes(2);
  });

  it('validates candidates atomically and isolates stored fields from mutation or payload forgery', async () => {
    const { deps } = mkDeps();
    const ex = createInboxActionExecutor(deps);
    const bads: Array<Partial<InboxActionCandidate>> = [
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
    for (const bad of bads) {
      expect(() =>
        reg(ex, c('good-in-bad-batch'), c('bad', 'sess-1', bad)),
      ).toThrow(InboxExecutionError);
    }
    expect((await run(ex, ['good-in-bad-batch']))[0].status).toBe(
      'skipped_stale',
    );

    const item = pb('pb-1', 'sess-1', {
      promptText: 'Original canonical prompt',
    });
    reg(ex, item);
    item.promptText = 'Mutated prompt';
    item.workspaceId = 'ws-2';
    item.sessionId = 'sess-evil';
    const forged = {
      actionIds: ['pb-1'],
      confirmed: true,
      promptText: 'Client-injected prompt',
      workspaceId: 'ws-2',
      sessionId: 'sess-evil',
      kind: 'archive_session',
    };
    const [res] = await ex.execute(forged as Parameters<Exec['execute']>[0]);
    expect(res).toMatchObject({
      status: 'succeeded',
      kind: 'dispatch_playbook',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
    });
    expect(deps.dispatchPrompt).toHaveBeenCalledWith(
      { workspaceId: 'ws-1' },
      'sess-1',
      'Original canonical prompt',
      expect.stringMatching(/^inbox:[a-f0-9]{64}$/),
    );
  });

  it('returns skipped_stale for forged, expired, evicted, and replayed actionIds', async () => {
    let clock = 10_000;
    const { deps } = mkDeps({
      now: () => clock,
      candidateTtlMs: 5_000,
      maxCandidates: 2,
    });
    const ex = createInboxActionExecutor(deps);
    reg(
      ex,
      c('oldest', 's1', { issuedAt: 10_000 }),
      c('mid', 's2', { issuedAt: 10_100 }),
      c('newest', 's3', { issuedAt: 10_101 }),
    );
    clock = 15_100;
    const exp = 'Action expired or already executed';
    expect(
      rows(await run(ex, ['forged-id', 'oldest', 'mid', 'newest'])),
    ).toEqual([
      ['forged-id', 'skipped_stale', exp, false],
      ['oldest', 'skipped_stale', exp, false],
      ['mid', 'skipped_stale', exp, false],
      ['newest', 'succeeded', undefined, true],
    ]);
    expect(rows(await run(ex, ['newest']))).toEqual([
      ['newest', 'skipped_stale', exp, false],
    ]);
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
  });

  it('enforces per-event optimistic lock without blocking sibling actions', async () => {
    const vers = new Map([
      ['evt-1', 'ver-2'],
      ['evt-2', 'ver-1'],
    ]);
    const { deps } = mkDeps({
      isEventVersionCurrent: vi.fn((id, v) => vers.get(id) === v),
    });
    const ex = createInboxActionExecutor(deps);
    reg(
      ex,
      c('a1', 'sess-1', { eventId: 'evt-1' }),
      c('a2', 'sess-2', { eventId: 'evt-2' }),
    );
    expect(rows(await run(ex, ['a1', 'a2']))).toEqual([
      ['a1', 'skipped_stale', 'Event changed since planning', false],
      ['a2', 'succeeded', undefined, true],
    ]);
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
    expect(deps.archiveSession).toHaveBeenCalledWith(
      { workspaceId: 'ws-1' },
      'sess-2',
    );
  });

  it('fails closed on untrusted workspace, non-idle session, and active or unreadable PR watch', async () => {
    const watch = new Map<string, boolean | undefined>([
      ['sess-watch-true', true],
      ['sess-watch-undef', undefined],
    ]);
    const { deps } = mkDeps({
      isSessionIdle: vi.fn(async (_rt, sid) => sid !== 'sess-busy'),
      hasActivePrWatch: vi.fn(async (_rt, sid) => {
        if (sid === 'sess-watch-throw') throw new Error('gh probe failed');
        return watch.get(sid);
      }),
    });
    const ex = createInboxActionExecutor(deps);
    reg(
      ex,
      c('untrusted', 'sess-u', { workspaceId: 'ws-untrusted' }),
      c('busy', 'sess-busy'),
      pb('watch-true', 'sess-watch-true'),
      pb('watch-undef', 'sess-watch-undef'),
      pb('watch-throw', 'sess-watch-throw'),
      c('archive-ok', 'sess-archive'),
    );
    const ids = [
      'untrusted',
      'busy',
      'watch-true',
      'watch-undef',
      'watch-throw',
      'archive-ok',
    ];
    expect(rows(await run(ex, ids))).toEqual([
      ['untrusted', 'failed', 'Workspace unavailable or untrusted', false],
      ['busy', 'skipped_busy', 'Session is no longer idle', false],
      [
        'watch-true',
        'skipped_watching',
        'Active PR watch owns this session',
        false,
      ],
      ['watch-undef', 'skipped_watching', 'PR watch status unavailable', false],
      ['watch-throw', 'skipped_watching', 'PR watch status unavailable', false],
      ['archive-ok', 'succeeded', undefined, true],
    ]);
    expect(deps.dispatchPrompt).not.toHaveBeenCalled();
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);
    expect(deps.hasActivePrWatch).not.toHaveBeenCalledWith(
      expect.anything(),
      'sess-archive',
    );
  });

  it('rejects overlapping execution on the same target without blocking unrelated targets', async () => {
    const gate = deferred<{ ok: true }>();
    const started = deferred<void>();
    const { deps } = mkDeps({
      dispatchPrompt: vi.fn(async (rt, sid) => {
        if (rt.workspaceId === 'ws-1' && sid === 'sess-1') {
          started.resolve();
          return gate.promise;
        }
        return { ok: true as const };
      }),
    });
    const ex = createInboxActionExecutor(deps);
    reg(ex, c('prior-archive'));
    const [prior] = await run(ex, ['prior-archive']);
    reg(
      ex,
      pb('a1', 'sess-1'),
      pb('a2', 'sess-1'),
      pb('a3', 'sess-2'),
      pb('a4', 'sess-1', { workspaceId: 'ws-2' }),
    );
    const first = run(ex, ['a1']);
    await started.promise;

    expect((await run(ex, ['a2']))[0].status).toBe('skipped_busy');
    await err(ex.undo(prior.executionId), 409);
    expect((await run(ex, ['a3', 'a4'])).map((r) => r.status)).toEqual([
      'succeeded',
      'succeeded',
    ]);
    gate.resolve({ ok: true });
    expect((await first)[0].status).toBe('succeeded');

    reg(ex, c('b1'), c('b2'), c('b3', 'sess-2'));
    expect(
      (await run(ex, ['b1', 'b2', 'b3'])).map((r) => [r.actionId, r.status]),
    ).toEqual([
      ['b1', 'succeeded'],
      ['b2', 'skipped_busy'],
      ['b3', 'succeeded'],
    ]);
  });

  it('computes deterministic idempotencyKey and sanitizes failure details', async () => {
    const keys: string[] = [];
    const dirty = `\u001b[31mBad\u0007 ${'X'.repeat(250)}\n    at fn (/secret/path/file.ts:42:10)`;
    const { deps } = mkDeps({
      dispatchPrompt: vi.fn(async (_rt, sid, _p, key) => {
        keys.push(key);
        if (sid === 'sess-reason') return { ok: false as const, reason: dirty };
        if (sid === 'sess-throw')
          throw new Error(
            'Bearer sk-secret-token\n    at fn (/internal/stack.ts:9:3)',
          );
        return { ok: true as const };
      }),
    });
    const ex = createInboxActionExecutor(deps);
    const noId = {
      eventId: 'evt-2',
      eventVersion: 'ver-2',
      playbookId: undefined,
      promptText: 'Inspect',
    };
    reg(
      ex,
      pb('pb-with-id', 'sess-1', { playbookId: 'pb-ci', promptText: 'Fix CI' }),
      pb('pb-no-id', 'sess-2', noId),
      pb('pb-reason', 'sess-reason', { promptText: 'Check' }),
      pb('pb-throw', 'sess-throw', { promptText: 'Check' }),
    );
    const res = await run(ex, [
      'pb-with-id',
      'pb-no-id',
      'pb-reason',
      'pb-throw',
    ]);
    const hash = (parts: string[]) =>
      `inbox:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
    expect(keys.slice(0, 2)).toEqual([
      hash(['ws-1', 'sess-1', 'evt-1', 'ver-1', 'pb-ci']),
      hash(['ws-1', 'sess-2', 'evt-2', 'ver-2', '']),
    ]);
    expect([res[0].canUndo, res[2].status]).toEqual([false, 'failed']);
    expect(res[2].detail!.length).toBeLessThanOrEqual(200);
    expect(res[2].detail).not.toContain('/secret/path');
    expect(res[2].detail).not.toMatch(/\p{Cc}/u);
    expect(res[3]).toMatchObject({
      status: 'failed',
      detail: 'Failed to dispatch playbook prompt',
    });
  });

  it('fails closed without leaking thrown probe or archive/unarchive errors', async () => {
    const boom = (m: string): never => {
      throw new Error(m);
    };
    const { deps } = mkDeps({
      isEventVersionCurrent: vi.fn((id) =>
        id === 'evt-ver-throw' ? boom('internal-secret-ver') : true,
      ),
      isSessionIdle: vi.fn(async (_rt, sid) =>
        sid === 'sess-idle-throw' ? boom('internal-secret-idle') : true,
      ),
      archiveSession: vi.fn(async (_rt, sid) =>
        sid === 'sess-arch-throw'
          ? boom('internal-secret-arch')
          : { ok: true as const },
      ),
      unarchiveSession: vi.fn(async () => boom('internal-secret-unarch')),
    });
    const ex = createInboxActionExecutor(deps);
    reg(
      ex,
      c('ver-throw', 's1', { eventId: 'evt-ver-throw' }),
      c('idle-throw', 'sess-idle-throw'),
      c('arch-throw', 'sess-arch-throw'),
      c('arch-ok', 'sess-ok'),
    );
    const res = await run(ex, [
      'ver-throw',
      'idle-throw',
      'arch-throw',
      'arch-ok',
    ]);
    expect(rows(res)).toEqual([
      ['ver-throw', 'skipped_stale', 'Event changed since planning', false],
      ['idle-throw', 'failed', 'Failed to verify session state', false],
      ['arch-throw', 'failed', 'Failed to archive session', false],
      ['arch-ok', 'succeeded', undefined, true],
    ]);
    for (const r of res)
      expect(r.detail ?? '').not.toContain('internal-secret');
    await err(ex.undo(res[2].executionId), 409);
    await err(ex.undo(res[3].executionId), 502, 'Failed to unarchive session');
    expect(ex.listAudit()[0].canUndo).toBe(true);
  });

  it('supports undo for succeeded archive_session and guards against invalid/double/concurrent/failing undo', async () => {
    let clock = 20_000;
    const gate = deferred<{ ok: true }>();
    const started = deferred<void>();
    const { deps } = mkDeps({
      now: () => clock,
      unarchiveSession: vi.fn(async () => {
        started.resolve();
        return gate.promise;
      }),
    });
    const ex = createInboxActionExecutor(deps);
    reg(
      ex,
      c('arch-1', 'sess-1', { issuedAt: 20_000 }),
      pb('pb-1', 'sess-2', { issuedAt: 20_000 }),
    );
    const [arch, disp] = await run(ex, ['arch-1', 'pb-1']);
    expect([arch.canUndo, disp.canUndo]).toEqual([true, false]);
    await err(ex.undo('missing-id'), 404);
    await err(ex.undo(disp.executionId), 400);

    clock = 25_000;
    const firstUndo = ex.undo(arch.executionId);
    await started.promise;
    await err(ex.undo(arch.executionId), 409);
    reg(ex, c('arch-during-undo', 'sess-1', { issuedAt: 25_000 }));
    expect((await run(ex, ['arch-during-undo']))[0].status).toBe(
      'skipped_busy',
    );

    gate.resolve({ ok: true });
    expect(await firstUndo).toMatchObject({
      status: 'undone',
      canUndo: false,
      undoneAt: 25_000,
    });
    expect(deps.unarchiveSession).toHaveBeenCalledTimes(1);
    await err(ex.undo(arch.executionId), 409);
    expect(deps.unarchiveSession).toHaveBeenCalledTimes(1);

    const { deps: fDeps, rts } = mkDeps({
      unarchiveSession: vi.fn(async () => ({
        ok: false as const,
        reason: 'Bridge temporarily unavailable',
      })),
    });
    const fEx = createInboxActionExecutor(fDeps);
    reg(fEx, c('arch-retry'));
    const [retryable] = await run(fEx, ['arch-retry']);
    await err(
      fEx.undo(retryable.executionId),
      409,
      'Bridge temporarily unavailable',
    );
    expect(fEx.listAudit()[0]).toMatchObject({
      status: 'succeeded',
      canUndo: true,
    });
    rts.delete('ws-1');
    await err(fEx.undo(retryable.executionId), 403);
    expect(fEx.listAudit()[0].canUndo).toBe(true);
  });

  it('persists audit ledger with 0600, restores across restarts, and resists corruption or unsafe files', async () => {
    const dir = tmp();
    const auditFilePath = join(dir, 'nested', 'inbox-audit.json');
    let clock = 50_000;
    const { deps } = mkDeps({
      auditFilePath,
      now: () => clock,
      maxAuditEntries: 3,
    });

    const first = createInboxActionExecutor(deps);
    reg(
      first,
      c('a1', 's1', { issuedAt: 50_000 }),
      c('a2', 's2', { issuedAt: 50_000 }),
    );
    const [e1] = await run(first, ['a1']);
    clock = 51_000;
    const [e2] = await run(first, ['a2']);
    if (process.platform !== 'win32')
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);

    const listed = first.listAudit();
    expect(listed.map((e) => e.executionId)).toEqual([
      e2.executionId,
      e1.executionId,
    ]);
    listed[0].status = 'failed';
    listed.pop();
    expect([first.listAudit().length, first.listAudit()[0].status]).toEqual([
      2,
      'succeeded',
    ]);

    clock = 52_000;
    const restored = createInboxActionExecutor(deps);
    expect(restored.listAudit().map((e) => e.executionId)).toEqual([
      e2.executionId,
      e1.executionId,
    ]);
    expect(await restored.undo(e1.executionId)).toMatchObject({
      status: 'undone',
      canUndo: false,
    });

    const afterUndo = createInboxActionExecutor(deps);
    const p1 = afterUndo
      .listAudit()
      .find((e) => e.executionId === e1.executionId);
    expect(p1).toMatchObject({
      status: 'undone',
      canUndo: false,
      undoneAt: 52_000,
    });
    await err(afterUndo.undo(e1.executionId), 409);

    reg(
      afterUndo,
      c('a3', 's3', { issuedAt: 52_000 }),
      c('a4', 's4', { issuedAt: 52_000 }),
    );
    await run(afterUndo, ['a3']);
    await run(afterUndo, ['a4']);
    expect(afterUndo.listAudit().map((e) => e.actionId)).toEqual([
      'a4',
      'a3',
      'a2',
    ]);

    const bad = {
      version: 1,
      entries: [
        {
          ...e2,
          executionId: 'bad-1',
          kind: 'dispatch_playbook',
          canUndo: true,
        },
      ],
    };
    for (const raw of [
      '{not-json',
      ' '.repeat(1024 * 1024 + 1),
      JSON.stringify(bad),
    ]) {
      writeFileSync(auditFilePath, raw, { mode: 0o600 });
      expect(createInboxActionExecutor(deps).listAudit()).toEqual([]);
    }

    if (process.platform !== 'win32') {
      writeFileSync(
        auditFilePath,
        JSON.stringify({ version: 1, entries: [e2] }),
        { mode: 0o600 },
      );
      chmodSync(auditFilePath, 0o644);
      const fromPerm = createInboxActionExecutor(deps);
      expect(fromPerm.listAudit()).toEqual([]);
      reg(fromPerm, c('heal', 's5', { issuedAt: 52_000 }));
      await run(fromPerm, ['heal']);
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);

      const decoy = join(dir, 'decoy.txt');
      writeFileSync(decoy, 'do-not-touch', { mode: 0o600 });
      rmSync(auditFilePath, { force: true });
      symlinkSync(decoy, auditFilePath);
      const fromLink = createInboxActionExecutor(deps);
      expect(fromLink.listAudit()).toEqual([]);
      reg(fromLink, c('replace-link', 's6', { issuedAt: 52_000 }));
      await run(fromLink, ['replace-link']);
      expect(lstatSync(auditFilePath).isSymbolicLink()).toBe(false);
      expect(statSync(auditFilePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(decoy, 'utf8')).toBe('do-not-touch');
    }
  });
});
