/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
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
type Rt = { workspaceId: string };
const ok = async () => ({ ok: true as const });
const c = (
  actionId = 'action-1',
  sessionId = 'sess-1',
  o: Partial<InboxActionCandidate> = {},
): InboxActionCandidate => {
  const kind = o.kind ?? 'archive_session';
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
    ...(kind === 'dispatch_playbook'
      ? { playbookId: 'pb-fix-ci', promptText: 'Check CI logs and fix tests.' }
      : {}),
    ...o,
  };
};
const pb = (
  id: string,
  sid = 'sess-1',
  o: Partial<InboxActionCandidate> = {},
) => c(id, sid, { kind: 'dispatch_playbook', ...o });
function mkDeps(o: Partial<InboxExecutorDeps<Rt>> = {}) {
  const rts = new Map<string, Rt>([
    ['ws-1', { workspaceId: 'ws-1' }],
    ['ws-2', { workspaceId: 'ws-2' }],
  ]);
  const deps: InboxExecutorDeps<Rt> = {
    getTrustedRuntime: vi.fn((id: string) => rts.get(id)),
    isEventVersionCurrent: vi.fn(() => true),
    isSessionIdle: vi.fn(async () => true),
    hasActivePrWatch: vi.fn(async () => false),
    archiveSession: vi.fn(ok),
    unarchiveSession: vi.fn(ok),
    dispatchPrompt: vi.fn(ok),
    now: () => 10_000,
    ...o,
  };
  return { deps, rts };
}
type Exec = ReturnType<typeof createInboxActionExecutor<Rt>>;
const mk = createInboxActionExecutor;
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
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const calls = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.calls;
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'inbox-executor-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('createInboxActionExecutor', () => {
  it('rejects unconfirmed, empty, malformed, and oversized batches without consuming candidates', async () => {
    const { deps } = mkDeps();
    const ex = mk(deps);
    reg(ex, c('a1'));
    const over = Array.from({ length: 101 }, (_, i) => `a-${i}`);
    for (const [ids, ok] of [
      [['a1'], false],
      [[], true],
      [over, true],
      [['   '], true],
    ] as Array<[string[], boolean]>)
      await err(run(ex, ids, ok), 400);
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
    const ex = mk(deps);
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
      const fn = () => reg(ex, c('good-in-bad-batch'), c('bad', 's1', bad));
      expect(fn).toThrow(InboxExecutionError);
    }
    eq((await run(ex, ['good-in-bad-batch']))[0].status, 'skipped_stale');
    const item = pb('pb-1', 'sess-1', { promptText: 'Original canonical' });
    reg(ex, item);
    const evil = {
      promptText: 'Mutated prompt',
      workspaceId: 'ws-2',
      sessionId: 'sess-evil',
    };
    Object.assign(item, evil);
    const forged = {
      actionIds: ['pb-1'],
      confirmed: true,
      ...evil,
      promptText: 'Client-injected prompt',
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
      'Original canonical',
      expect.stringMatching(/^inbox:[a-f0-9]{64}$/),
    );
  });

  it('returns skipped_stale for forged, expired, evicted, and replayed actionIds', async () => {
    let clock = 10_000;
    const opt = { now: () => clock, candidateTtlMs: 5_000, maxCandidates: 2 };
    const { deps } = mkDeps(opt);
    const ex = mk(deps);
    reg(
      ex,
      c('oldest', 's1', { issuedAt: 10_000 }),
      c('mid', 's2', { issuedAt: 10_100 }),
      c('newest', 's3', { issuedAt: 10_101 }),
    );
    clock = 15_100;
    const exp = 'Action expired or already executed';
    eq(rows(await run(ex, ['forged-id', 'oldest', 'mid', 'newest'])), [
      ['forged-id', 'skipped_stale', exp, false],
      ['oldest', 'skipped_stale', exp, false],
      ['mid', 'skipped_stale', exp, false],
      ['newest', 'succeeded', undefined, true],
    ]);
    eq(rows(await run(ex, ['newest'])), [
      ['newest', 'skipped_stale', exp, false],
    ]);
    expect(deps.archiveSession).toHaveBeenCalledTimes(1);

    // Same-issuedAt cohort above maxCandidates does not evict its own L0 entries; newer batch evicts older
    let cohortClock = 20_000;
    const { deps: cDeps } = mkDeps({
      now: () => cohortClock,
      maxCandidates: 2,
    });
    const cEx = mk(cDeps);
    reg(
      cEx,
      c('same-1', 's1', { issuedAt: 20_000 }),
      c('same-2', 's2', { issuedAt: 20_000 }),
      c('same-3', 's3', { issuedAt: 20_000 }),
    );
    eq(
      (await run(cEx, ['same-1', 'same-2', 'same-3'])).map((r) => r.status),
      ['succeeded', 'succeeded', 'succeeded'],
    );
    reg(
      cEx,
      c('old-1', 's4', { issuedAt: 20_000 }),
      c('old-2', 's5', { issuedAt: 20_000 }),
    );
    cohortClock = 20_100;
    reg(cEx, c('newer-1', 's6', { issuedAt: 20_100 }));
    eq(
      (await run(cEx, ['old-1', 'old-2', 'newer-1'])).map((r) => r.status),
      ['skipped_stale', 'succeeded', 'succeeded'],
    );
    // Hard safety cap clamps single same-issuedAt cohort above max(maxCandidates * 4, 2000)
    cohortClock = 20_200;
    reg(
      cEx,
      ...Array.from({ length: 2005 }, (_, i) =>
        c(`hc-${i}`, `shc-${i}`, { issuedAt: 20_200 }),
      ),
    );
    eq(
      (await run(cEx, ['hc-0', 'hc-4', 'hc-5', 'hc-2004'])).map(
        (r) => r.status,
      ),
      ['skipped_stale', 'skipped_stale', 'succeeded', 'succeeded'],
    );
  });

  it('enforces per-event optimistic lock across primary and merged sibling events without blocking sibling actions', async () => {
    const vers = new Map([
      ['evt-1', 'ver-2'],
      ['evt-2', 'ver-1'],
      ['evt-3', 'ver-1'],
      ['evt-sib', 'ver-2'],
    ]);
    const { deps } = mkDeps({
      isEventVersionCurrent: vi.fn((id, v) => vers.get(id) === v),
    });
    const ex = mk(deps);
    expect(() =>
      reg(
        ex,
        pb('bad-merged', 's1', {
          mergedEvents: [{ eventId: '', eventVersion: 'v1' }],
        }),
      ),
    ).toThrow(InboxExecutionError);
    expect(() =>
      reg(
        ex,
        pb('too-many-merged', 's1', {
          mergedEvents: Array.from({ length: 17 }, (_, i) => ({
            eventId: `e-${i}`,
            eventVersion: 'v1',
          })),
        }),
      ),
    ).toThrow(InboxExecutionError);
    for (const badMerged of [
      'evt-1' as unknown as InboxActionCandidate['mergedEvents'],
      [{ eventId: 'evt-1', eventVersion: ' ' }],
      [null as unknown as { eventId: string; eventVersion: string }],
    ]) {
      expect(() =>
        reg(ex, pb('bad-merged-shape', 's1', { mergedEvents: badMerged })),
      ).toThrow(InboxExecutionError);
    }
    const mergedRefs = [{ eventId: 'evt-sib', eventVersion: 'ver-1' }];
    reg(
      ex,
      c('a1', 's1', { eventId: 'evt-1' }),
      c('a2', 's2', { eventId: 'evt-2' }),
      pb('a3', 's3', {
        eventId: 'evt-3',
        eventVersion: 'ver-1',
        mergedEvents: mergedRefs,
      }),
    );
    mergedRefs.pop();
    eq(rows(await run(ex, ['a1', 'a2', 'a3'])), [
      ['a1', 'skipped_stale', 'Event changed since planning', false],
      ['a2', 'succeeded', undefined, true],
      ['a3', 'skipped_stale', 'Event changed since planning', false],
    ]);
    eq(calls(deps.archiveSession), [[{ workspaceId: 'ws-1' }, 's2']]);
    expect(deps.dispatchPrompt).not.toHaveBeenCalled();
  });

  it('fails closed on untrusted workspace, non-idle session, and active or unreadable PR watch', async () => {
    const watch = new Map<string, boolean | undefined>([
      ['sess-watch-true', true],
      ['sess-watch-key', true],
      ['sess-watch-undef', undefined],
    ]);
    const wk = 'github.com/org/repo#9';
    const { deps } = mkDeps({
      isSessionIdle: vi.fn(async (_rt, sid) => sid !== 'sess-busy'),
      hasActivePrWatch: vi.fn(async (_rt, sid, key) => {
        if (sid === 'sess-watch-throw') throw new Error('gh probe failed');
        return key === wk ? false : watch.get(sid);
      }),
    });
    const ex = mk(deps);
    expect(() => reg(ex, pb('bad-wk', 's1', { watchKey: 'a\0b' }))).toThrow(
      InboxExecutionError,
    );
    const batch = [
      c('untrusted', 'sess-u', { workspaceId: 'ws-untrusted' }),
      c('busy', 'sess-busy'),
      pb('watch-true', 'sess-watch-true'),
      pb('watch-key-ok', 'sess-watch-key', { watchKey: wk }),
      pb('watch-undef', 'sess-watch-undef'),
      pb('watch-throw', 'sess-watch-throw'),
      c('archive-ok', 'sess-archive'),
    ];
    reg(ex, ...batch);
    const unav = 'PR watch status unavailable';
    const owned = 'Active PR watch owns this session';
    eq(
      rows(
        await run(
          ex,
          batch.map((x) => x.actionId),
        ),
      ),
      [
        ['untrusted', 'failed', 'Workspace unavailable or untrusted', false],
        ['busy', 'skipped_busy', 'Session is no longer idle', false],
        ['watch-true', 'skipped_watching', owned, false],
        ['watch-key-ok', 'succeeded', undefined, false],
        ['watch-undef', 'skipped_watching', unav, false],
        ['watch-throw', 'skipped_watching', unav, false],
        ['archive-ok', 'succeeded', undefined, true],
      ],
    );
    eq(
      [calls(deps.dispatchPrompt).length, calls(deps.archiveSession).length],
      [1, 1],
    );
    expect(deps.hasActivePrWatch).toHaveBeenCalledWith(
      expect.anything(),
      'sess-watch-key',
      wk,
    );
    expect(deps.hasActivePrWatch).not.toHaveBeenCalledWith(
      expect.anything(),
      'sess-archive',
      undefined,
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
        return ok();
      }),
    });
    const ex = mk(deps);
    reg(ex, c('prior-archive'));
    const [prior] = await run(ex, ['prior-archive']);
    const w2 = { workspaceId: 'ws-2' };
    reg(ex, pb('a1'), pb('a2'), pb('a3', 'sess-2'), pb('a4', 'sess-1', w2));
    const first = run(ex, ['a1']);
    await started.promise;
    eq((await run(ex, ['a2']))[0].status, 'skipped_busy');
    await err(ex.undo(prior.executionId), 409);
    eq(
      (await run(ex, ['a3', 'a4'])).map((r) => r.status),
      ['succeeded', 'succeeded'],
    );
    gate.resolve({ ok: true });
    eq((await first)[0].status, 'succeeded');
    reg(ex, c('b1'), c('b2'), c('b3', 'sess-2'));
    const bRes = await run(ex, ['b1', 'b2', 'b3']);
    eq(
      bRes.map((r) => [r.actionId, r.status]),
      [
        ['b1', 'succeeded'],
        ['b2', 'skipped_busy'],
        ['b3', 'succeeded'],
      ],
    );
  });

  it('computes deterministic idempotencyKey and sanitizes failure details', async () => {
    const keys: string[] = [];
    const dirty = `\u001b[31mBad\u0007 ${'X'.repeat(250)}\n    at fn (/secret/path/file.ts:42:10)`;
    const { deps } = mkDeps({
      dispatchPrompt: vi.fn(async (_rt, sid, _p, key) => {
        keys.push(key);
        if (sid === 'sess-reason') return { ok: false as const, reason: dirty };
        if (sid === 'sess-throw')
          throw new Error('Bearer sk-secret\n    at fn (/internal/stack.ts:9)');
        return ok();
      }),
    });
    const ex = mk(deps);
    const noId = {
      eventId: 'evt-2',
      eventVersion: 'ver-2',
      playbookId: undefined,
      promptText: 'Inspect',
    };
    const batch = [
      pb('pb-with-id', 'sess-1', { playbookId: 'pb-ci', promptText: 'Fix CI' }),
      pb('pb-no-id', 'sess-2', noId),
      pb('pb-reason', 'sess-reason', { promptText: 'Check' }),
      pb('pb-throw', 'sess-throw', { promptText: 'Check' }),
    ];
    reg(ex, ...batch);
    const res = await run(
      ex,
      batch.map((x) => x.actionId),
    );
    const hash = (parts: string[]) =>
      `inbox:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
    eq(keys.slice(0, 2), [
      hash(['ws-1', 'sess-1', 'evt-1', 'ver-1', 'pb-ci', 'Fix CI']),
      hash(['ws-1', 'sess-2', 'evt-2', 'ver-2', '', 'Inspect']),
    ]);
    // Expanded merged prompt with same event identity gets a distinct idempotency key
    reg(
      ex,
      pb('pb-merged', 'sess-1', {
        playbookId: 'pb-ci',
        promptText: 'Fix CI #1, #2',
      }),
    );
    eq((await run(ex, ['pb-merged']))[0].status, 'succeeded');
    expect(keys.at(-1)).toBe(
      hash(['ws-1', 'sess-1', 'evt-1', 'ver-1', 'pb-ci', 'Fix CI #1, #2']),
    );
    expect(keys.at(-1)).not.toBe(keys[0]);

    // Merged sibling event version or ID changes produce distinct idempotency keys even with identical promptText
    const sibV1 = [{ eventId: 'evt-2', eventVersion: 'v1' }];
    const sibV2 = [{ eventId: 'evt-2', eventVersion: 'v2' }];
    const sibOther = [{ eventId: 'evt-3', eventVersion: 'v1' }];
    reg(
      ex,
      pb('pb-sib-1', 'sess-1', {
        playbookId: 'pb-ci',
        promptText: 'Fix CI #1, #2',
        mergedEvents: sibV1,
      }),
    );
    eq((await run(ex, ['pb-sib-1']))[0].status, 'succeeded');
    const kSib1 = keys.at(-1);
    reg(
      ex,
      pb('pb-sib-1-dup', 'sess-1', {
        playbookId: 'pb-ci',
        promptText: 'Fix CI #1, #2',
        mergedEvents: sibV1,
      }),
    );
    eq((await run(ex, ['pb-sib-1-dup']))[0].status, 'succeeded');
    expect(keys.at(-1)).toBe(kSib1);
    reg(
      ex,
      pb('pb-sib-2', 'sess-1', {
        playbookId: 'pb-ci',
        promptText: 'Fix CI #1, #2',
        mergedEvents: sibV2,
      }),
    );
    eq((await run(ex, ['pb-sib-2']))[0].status, 'succeeded');
    const kSib2 = keys.at(-1);
    reg(
      ex,
      pb('pb-sib-other', 'sess-1', {
        playbookId: 'pb-ci',
        promptText: 'Fix CI #1, #2',
        mergedEvents: sibOther,
      }),
    );
    eq((await run(ex, ['pb-sib-other']))[0].status, 'succeeded');
    const kSibOther = keys.at(-1);
    expect(new Set([kSib1, kSib2, kSibOther]).size).toBe(3);
    const d2 = res[2].detail!;
    eq(
      [
        res[0].canUndo,
        res[2].status,
        d2.length <= 200,
        d2.includes('/secret/path'),
        /\p{Cc}/u.test(d2),
      ],
      [false, 'failed', true, false, false],
    );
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
        sid === 'sess-arch-throw' ? boom('internal-secret-arch') : ok(),
      ),
      unarchiveSession: vi.fn(async () => boom('internal-secret-unarch')),
    });
    const ex = mk(deps);
    const items = [
      c('ver-throw', 's1', { eventId: 'evt-ver-throw' }),
      c('idle-throw', 'sess-idle-throw'),
      c('arch-throw', 'sess-arch-throw'),
      c('arch-ok', 'sess-ok'),
    ];
    reg(ex, ...items);
    const res = await run(
      ex,
      items.map((x) => x.actionId),
    );
    eq(rows(res), [
      ['ver-throw', 'skipped_stale', 'Event changed since planning', false],
      ['idle-throw', 'failed', 'Failed to verify session state', false],
      ['arch-throw', 'failed', 'Failed to archive session', false],
      ['arch-ok', 'succeeded', undefined, true],
    ]);
    for (const r of res)
      expect(r.detail ?? '').not.toContain('internal-secret');
    await err(ex.undo(res[2].executionId), 409);
    await err(ex.undo(res[3].executionId), 502, 'Failed to unarchive session');
    eq(ex.listAudit()[0].canUndo, true);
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
    const ex = mk(deps);
    reg(
      ex,
      c('arch-1', 'sess-1', { issuedAt: clock }),
      pb('pb-1', 'sess-2', { issuedAt: clock }),
    );
    const [arch, disp] = await run(ex, ['arch-1', 'pb-1']);
    expect([arch.canUndo, disp.canUndo]).toEqual([true, false]);
    await err(ex.undo('missing-id'), 404);
    await err(ex.undo(disp.executionId), 400);
    clock = 25_000;
    const firstUndo = ex.undo(arch.executionId);
    await started.promise;
    await err(ex.undo(arch.executionId), 409);
    reg(ex, c('arch-during-undo', 'sess-1', { issuedAt: clock }));
    expect((await run(ex, ['arch-during-undo']))[0].status).toBe(
      'skipped_busy',
    );
    gate.resolve({ ok: true });
    expect(await firstUndo).toMatchObject({
      status: 'undone',
      canUndo: false,
      undoneAt: 25_000,
    });
    await err(ex.undo(arch.executionId), 409);
    expect(deps.unarchiveSession).toHaveBeenCalledTimes(1);
    const { deps: fDeps, rts } = mkDeps({
      unarchiveSession: vi.fn(async () => ({
        ok: false as const,
        reason: 'Bridge temporarily unavailable',
      })),
    });
    const fEx = mk(fDeps);
    reg(fEx, c('arch-retry'));
    const [retryable] = await run(fEx, ['arch-retry']);
    const msg = 'Bridge temporarily unavailable';
    await err(fEx.undo(retryable.executionId), 409, msg);
    expect(fEx.listAudit()[0]).toMatchObject({
      status: 'succeeded',
      canUndo: true,
    });
    rts.delete('ws-1');
    await err(fEx.undo(retryable.executionId), 403);
    eq(fEx.listAudit()[0].canUndo, true);
  });

  it('keeps sanitized maintenance error detail on a succeeded manual archive audit', async () => {
    const { deps } = mkDeps({
      archiveSession: vi.fn(async () => ({
        ok: true as const,
        maintenanceError: 'scheduled task update failed',
      })),
    });
    const ex = mk(deps);
    reg(ex, c('maint-ok'));
    const [entry] = await run(ex, ['maint-ok']);
    expect(entry).toMatchObject({
      status: 'succeeded',
      canUndo: true,
      detail: 'scheduled task update failed',
    });
    expect(ex.listAudit()[0]?.detail).toBe('scheduled task update failed');
  });

  it('persists audit ledger with 0600, restores across restarts, and resists corruption or unsafe files', async () => {
    const dir = tmp();
    const fp = join(dir, 'nested', 'inbox-audit.json');
    let clock = 50_000;
    const { deps } = mkDeps({
      auditFilePath: fp,
      now: () => clock,
      maxAuditEntries: 3,
    });
    const mkEx = () => mk(deps);
    const at = () => ({ issuedAt: clock });
    const first = mkEx();
    reg(first, c('a1', 's1', at()), c('a2', 's2', at()));
    const [e1] = await run(first, ['a1']);
    clock = 51_000;
    const [e2] = await run(first, ['a2']);
    if (process.platform !== 'win32') eq(fs.statSync(fp).mode & 0o777, 0o600);
    const listed = first.listAudit();
    const ids = (x: Exec) => x.listAudit().map((e) => e.executionId);
    eq(
      listed.map((e) => e.executionId),
      [e2.executionId, e1.executionId],
    );
    listed[0].status = 'failed';
    listed.pop();
    eq(
      [first.listAudit().length, first.listAudit()[0].status],
      [2, 'succeeded'],
    );
    clock = 52_000;
    const restored = mkEx();
    eq(ids(restored), [e2.executionId, e1.executionId]);
    const un = await restored.undo(e1.executionId);
    expect(un).toMatchObject({ status: 'undone', canUndo: false });
    const after = mkEx();
    const found = after
      .listAudit()
      .find((e) => e.executionId === e1.executionId);
    expect(found).toMatchObject({
      status: 'undone',
      canUndo: false,
      undoneAt: 52_000,
    });
    await err(after.undo(e1.executionId), 409);
    reg(after, c('a3', 's3', at()), c('a4', 's4', at()));
    await run(after, ['a3']);
    await run(after, ['a4']);
    eq(
      after.listAudit().map((e) => e.actionId),
      ['a4', 'a3', 'a2'],
    );
    expect(
      after.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: e1.eventId,
        eventVersion: e1.eventVersion,
      }),
    ).toBe(true);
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
    const bads = [
      '{not-json',
      ' '.repeat(1024 * 1024 + 1),
      JSON.stringify(bad),
    ];
    for (const raw of bads) {
      fs.writeFileSync(fp, raw, { mode: 0o600 });
      eq(mkEx().listAudit(), []);
    }
    if (process.platform !== 'win32') {
      const heal = async (id: string, sid: string) => {
        const ex = mkEx();
        eq(ex.listAudit(), []);
        reg(ex, c(id, sid, { issuedAt: clock }));
        await run(ex, [id]);
      };
      const w600 = (p: string, s: string) =>
        fs.writeFileSync(p, s, { mode: 0o600 });
      w600(fp, JSON.stringify({ version: 1, entries: [e2] }));
      fs.chmodSync(fp, 0o644);
      await heal('heal', 's5');
      eq(fs.statSync(fp).mode & 0o777, 0o600);
      const decoy = join(dir, 'decoy.txt');
      w600(decoy, 'do-not-touch');
      fs.rmSync(fp, { force: true });
      fs.symlinkSync(decoy, fp);
      await heal('replace-link', 's6');
      const m = fs.statSync(fp).mode & 0o777;
      const got = [
        fs.lstatSync(fp).isSymbolicLink(),
        m,
        fs.readFileSync(decoy, 'utf8'),
      ];
      eq(got, [false, 0o600, 'do-not-touch']);
    }
  });

  it('demotes earlier undoable archives for the same target on execute and restoreAudit', async () => {
    const fp = join(tmp(), 'audit.json');
    let clock = 10_000;
    const { deps } = mkDeps({ auditFilePath: fp, now: () => clock });
    const ex = mk(deps);
    const w2 = { workspaceId: 'ws-2', issuedAt: clock };
    reg(ex, c('a1', 's1', { issuedAt: clock }), c('w2', 's1', w2));
    const [e1, other] = await run(ex, ['a1', 'w2']);
    clock = 20_000;
    reg(ex, c('a2', 's1', { issuedAt: clock }));
    const [e2] = await run(ex, ['a2']);
    const can = (src: Exec, ...ids: string[]) => {
      const xs = src.listAudit();
      return ids.map((id) => xs.find((e) => e.executionId === id)?.canUndo);
    };
    expect(can(ex, e1.executionId, e2.executionId, other.executionId)).toEqual([
      false,
      true,
      true,
    ]);
    await err(ex.undo(e1.executionId), 409);
    expect(deps.unarchiveSession).not.toHaveBeenCalled();
    expect((await ex.undo(e2.executionId)).status).toBe('undone');
    const ent = (b: typeof e1, id: string, at: number, x = {}) => ({
      ...b,
      executionId: id,
      executedAt: at,
      canUndo: true,
      ...x,
    });
    const undone = { status: 'undone', canUndo: false };
    const entries = [
      ent(e2, 'new-same', 2000),
      ent(e1, 'old-same', 1000),
      ent(other, 'new-undone', 3000, undone),
      ent(other, 'old-stale', 1500),
    ];
    fs.writeFileSync(fp, JSON.stringify({ version: 1, entries }), {
      mode: 0o600,
    });
    const restored = mk(deps);
    expect(can(restored, 'old-same', 'new-same', 'old-stale')).toEqual([
      false,
      true,
      false,
    ]);
    await err(restored.undo('old-same'), 409);
    await err(restored.undo('old-stale'), 409);
    expect((await restored.undo('new-same')).status).toBe('undone');
  });

  it('validates optional modelServiceId, switches model before dispatch_playbook, and fails closed on switch failure', async () => {
    const order: string[] = [];
    const setSessionModel = vi.fn(
      async (
        _rt: Rt,
        sid: string,
        mid: string,
      ): Promise<{ ok: true } | { ok: false; reason: string }> => {
        order.push(`set:${sid}:${mid}`);
        return { ok: true };
      },
    );
    const dispatchPrompt = vi.fn(async (_rt: Rt, sid: string) => {
      order.push(`dispatch:${sid}`);
      return { ok: true as const };
    });
    const { deps } = mkDeps({ setSessionModel, dispatchPrompt });
    const ex = mk(deps);
    reg(ex, pb('pb-1', 's1'), c('arch-1', 's2'));

    // Malformed modelServiceId throws 400 without consuming candidates.
    for (const bad of [
      '',
      '   ',
      '\nmodel',
      'bad\u0007id',
      ' inbox-http:channel ',
      'a'.repeat(257),
      ' '.repeat(513) + 'a',
      99 as unknown as string,
    ]) {
      await err(
        ex.execute({
          actionIds: ['pb-1'],
          confirmed: true,
          modelServiceId: bad,
        }),
        400,
        'Invalid modelServiceId',
      );
    }
    expect(setSessionModel).not.toHaveBeenCalled();
    expect(dispatchPrompt).not.toHaveBeenCalled();

    // Valid trimmed modelServiceId switches before dispatch_playbook and skips archive_session.
    const res = await ex.execute({
      actionIds: ['pb-1', 'arch-1'],
      confirmed: true,
      modelServiceId: '  deepseek-flash(ch-a)  ',
    });
    expect(rows(res)).toEqual([
      ['pb-1', 'succeeded', undefined, false],
      ['arch-1', 'succeeded', undefined, true],
    ]);
    expect(order).toEqual(['set:s1:deepseek-flash(ch-a)', 'dispatch:s1']);

    // Fail-closed when setSessionModel fails or throws: never dispatches prompt.
    setSessionModel
      .mockResolvedValueOnce({ ok: false, reason: '429 rate limited' })
      .mockRejectedValueOnce(new Error('boom'));
    reg(ex, pb('pb-fail-1', 's1'), pb('pb-fail-2', 's2'));
    const failRes = await ex.execute({
      actionIds: ['pb-fail-1', 'pb-fail-2'],
      confirmed: true,
      modelServiceId: 'deepseek-flash(ch-a)',
    });
    expect(rows(failRes)).toEqual([
      ['pb-fail-1', 'failed', '429 rate limited', false],
      ['pb-fail-2', 'failed', 'Failed to switch session model', false],
    ]);
    expect(dispatchPrompt).toHaveBeenCalledTimes(1);

    // Fail-closed when modelServiceId is requested but setSessionModel dep is omitted.
    const { deps: noSwitchDeps } = mkDeps();
    const exNoSwitch = mk(noSwitchDeps);
    reg(exNoSwitch, pb('pb-noswitch', 's1'));
    const noSwitchRes = await exNoSwitch.execute({
      actionIds: ['pb-noswitch'],
      confirmed: true,
      modelServiceId: 'deepseek-flash(ch-a)',
    });
    expect(rows(noSwitchRes)).toEqual([
      [
        'pb-noswitch',
        'failed',
        'Session model switching is unavailable',
        false,
      ],
    ]);
    expect(noSwitchDeps.dispatchPrompt).not.toHaveBeenCalled();

    // Applies default repair pool when modelServiceId is omitted and fails closed on failure.
    const applyDefaultRepairModel = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const })
      .mockResolvedValueOnce({ ok: false as const, reason: 'pool exhausted' });
    const { deps: poolDeps } = mkDeps({ applyDefaultRepairModel });
    const exPool = mk(poolDeps);
    reg(exPool, pb('pb-pool-ok', 's1'), pb('pb-pool-fail', 's2'));
    const poolRes = await exPool.execute({
      actionIds: ['pb-pool-ok', 'pb-pool-fail'],
      confirmed: true,
    });
    expect(rows(poolRes)).toEqual([
      ['pb-pool-ok', 'succeeded', undefined, false],
      ['pb-pool-fail', 'failed', 'pool exhausted', false],
    ]);
    expect(poolDeps.dispatchPrompt).toHaveBeenCalledTimes(1);

    const applyRepair = vi.fn(async () => ({ ok: true as const }));
    const dispatchPlaybookWithModelPool = vi.fn(async () => ({
      ok: true as const,
      modelRouting: {
        outcome: 'selected' as const,
        poolId: 'pool-1',
        modelServiceId: 'flash-a',
      },
    }));
    const { deps: combinedDeps } = mkDeps({
      applyDefaultRepairModel: applyRepair,
      dispatchPlaybookWithModelPool,
    });
    const exCombined = mk(combinedDeps);
    reg(exCombined, pb('pb-combined', 's1'));
    const combinedRes = await exCombined.execute({
      actionIds: ['pb-combined'],
      confirmed: true,
    });
    expect(rows(combinedRes)).toEqual([
      ['pb-combined', 'succeeded', undefined, false],
    ]);
    expect(applyRepair).not.toHaveBeenCalled();
    expect(dispatchPlaybookWithModelPool).toHaveBeenCalledOnce();
    expect(combinedDeps.dispatchPrompt).not.toHaveBeenCalled();
  });

  it('persists execution source and suppresses autopilot after undo across restarts until manually re-archived', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-exec-src-'));
    dirs.push(dir);
    const auditFilePath = join(dir, 'audit.json');
    const { deps } = mkDeps({ auditFilePath });
    const ex1 = mk(deps);
    expect(() =>
      reg(ex1, c('bad-src', 's1', { source: 'bot' as never })),
    ).toThrow(InboxExecutionError);

    reg(
      ex1,
      c('auto-1', 's1', {
        eventId: 'evt-1',
        eventVersion: 'v1',
        source: 'autopilot',
      }),
    );
    const [r1] = await run(ex1, ['auto-1']);
    expect(r1).toMatchObject({ status: 'succeeded', source: 'autopilot' });
    expect(
      ex1.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'v1',
      }),
    ).toBe(false);

    // Undo sets anti-bounce suppression for both (evt-1, v1) and session s1
    const undone = await ex1.undo(r1.executionId);
    expect(undone).toMatchObject({ status: 'undone', source: 'autopilot' });
    expect(
      ex1.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'v1',
      }),
    ).toBe(true);
    expect(
      ex1.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-new',
        eventVersion: 'v2',
      }),
    ).toBe(true);

    // Restart executor from 0600 persisted audit file: suppression survives restart
    const ex2 = mk(deps);
    expect(ex2.listAudit()[0]).toMatchObject({
      executionId: r1.executionId,
      status: 'undone',
      source: 'autopilot',
    });
    expect(
      ex2.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'v1',
      }),
    ).toBe(true);

    // Direct executor-level TOCTOU guard: a pre-registered autopilot candidate for a
    // suppressed session/event is rejected with skipped_stale inside executeOne
    reg(
      ex2,
      c('auto-race', 's1', {
        eventId: 'evt-1',
        eventVersion: 'v1',
        source: 'autopilot',
      }),
    );
    const [rRace] = await run(ex2, ['auto-race']);
    expect(rRace).toMatchObject({
      status: 'skipped_stale',
      source: 'autopilot',
    });

    // Manual archive still works and clears session-level suppression for future new events,
    // while keeping the previously undone (evt-1, v1) suppressed
    reg(
      ex2,
      c('man-1', 's1', {
        eventId: 'evt-2',
        eventVersion: 'v2',
        source: 'manual',
      }),
    );
    const [rMan] = await run(ex2, ['man-1']);
    expect(rMan).toMatchObject({ status: 'succeeded', source: 'manual' });
    expect(
      ex2.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-3',
        eventVersion: 'v3',
      }),
    ).toBe(false);
    expect(
      ex2.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'v1',
      }),
    ).toBe(true);

    // Locked archive path also rejects when any merged event version is suppressed
    const reserve = vi.fn(() => true);
    const archive = vi.fn(async () => ({ ok: true as const }));
    const ex3 = mk({ ...deps, archiveSession: archive });
    await ex3.withTargetLock('ws-1', 's1', 'dec-merged', async (doArchive) => {
      const result = await doArchive(
        c('dec-merged', 's1', {
          eventId: 'evt-3',
          eventVersion: 'v3',
          mergedEvents: [{ eventId: 'evt-1', eventVersion: 'v1' }],
          source: 'autopilot',
        }),
        reserve,
        () => {},
      );
      expect(result).toBeUndefined();
    });
    expect(reserve).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });
});
