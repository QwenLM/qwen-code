/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxActionExecutor,
  type InboxActionCandidate,
  type InboxExecutorDeps,
} from './executor.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type Rt = { workspaceId: string };
const ok = async () => ({ ok: true as const });
const c = (
  actionId: string,
  sessionId: string,
  over: Partial<InboxActionCandidate> = {},
): InboxActionCandidate => ({
  actionId,
  kind: 'archive_session',
  workspaceId: 'ws-1',
  sessionId,
  eventId: 'evt-1',
  eventVersion: 'ver-1',
  title: 'Archive session',
  reason: 'Session completed cleanly',
  issuedAt: 10_000,
  ...over,
});
function mkDeps(over: Partial<InboxExecutorDeps<Rt>> = {}) {
  const deps: InboxExecutorDeps<Rt> = {
    getTrustedRuntime: (id) =>
      id === 'ws-1' ? { workspaceId: 'ws-1' } : undefined,
    isEventVersionCurrent: vi.fn(() => true),
    isSessionIdle: vi.fn(async () => true),
    hasActivePrWatch: vi.fn(async () => false),
    archiveSession: vi.fn(ok),
    unarchiveSession: vi.fn(ok),
    dispatchPrompt: vi.fn(ok),
    now: () => 10_000,
    ...over,
  };
  return deps;
}

describe('createInboxActionExecutor autopilot guards', () => {
  it('revalidates autopilot candidates inside the target lock and skips fail-closed on false or throw', async () => {
    const revalidate = vi
      .fn<
        (target: {
          workspaceId: string;
          sessionId: string;
          eventId: string;
          eventVersion: string;
        }) => Promise<boolean>
      >()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('probe failed'))
      .mockResolvedValueOnce(true);
    const deps = mkDeps({ revalidateAutopilotCandidate: revalidate });
    const ex = createInboxActionExecutor(deps);
    ex.registerCandidates([
      c('auto-1', 'sess-1', { source: 'autopilot', eventId: 'evt-1' }),
      c('auto-2', 'sess-2', { source: 'autopilot', eventId: 'evt-2' }),
      c('auto-3', 'sess-3', { source: 'autopilot', eventId: 'evt-3' }),
      c('manual-1', 'sess-4', { source: 'manual', eventId: 'evt-4' }),
    ]);
    const res = await ex.execute({
      actionIds: ['auto-1', 'auto-2', 'auto-3', 'manual-1'],
      confirmed: true,
    });
    expect(res.map((r) => [r.actionId, r.status])).toEqual([
      ['auto-1', 'skipped_stale'],
      ['auto-2', 'skipped_stale'],
      ['auto-3', 'succeeded'],
      ['manual-1', 'succeeded'],
    ]);
    expect(revalidate).toHaveBeenCalledTimes(3);
    expect(deps.archiveSession).toHaveBeenCalledTimes(2);
  });

  it('preserves undone audit tombstones when repeated failures exceed maxAuditEntries', async () => {
    const deps = mkDeps({
      maxAuditEntries: 4,
      archiveSession: vi
        .fn()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValue({ ok: false, reason: 'locked' }),
    });
    const ex = createInboxActionExecutor(deps);
    ex.registerCandidates([c('a-ok', 'sess-ok', { source: 'autopilot' })]);
    const [okEntry] = await ex.execute({
      actionIds: ['a-ok'],
      confirmed: true,
    });
    expect(okEntry.status).toBe('succeeded');
    await ex.undo(okEntry.executionId);
    for (let i = 0; i < 10; i++) {
      ex.registerCandidates([
        c(`fail-${i}`, `sess-fail-${i}`, {
          source: 'autopilot',
          eventId: `evt-fail-${i}`,
        }),
      ]);
      const [r] = await ex.execute({
        actionIds: [`fail-${i}`],
        confirmed: true,
      });
      expect(r.status).toBe('failed');
    }
    const audit = ex.listAudit();
    expect(audit.length).toBeLessThanOrEqual(4);
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 'sess-ok',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
  });

  it('keeps the newest archive undoable when audit history is full of undone entries', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-cap-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    for (const source of ['autopilot', 'manual'] as const) {
      const deps = mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 4,
        maxSuppressionEntries: 4,
      });
      const ex = createInboxActionExecutor(deps);
      for (let i = 0; i < 4; i++) {
        ex.registerCandidates([
          c(`u-${i}`, `sess-u-${i}`, { source, eventId: `evt-u-${i}` }),
        ]);
        const [e] = await ex.execute({
          actionIds: [`u-${i}`],
          confirmed: true,
        });
        await ex.undo(e.executionId);
      }
      ex.registerCandidates([
        c('new-1', 'sess-new', { source, eventId: 'evt-new' }),
      ]);
      const [newEntry] = await ex.execute({
        actionIds: ['new-1'],
        confirmed: true,
      });
      expect(newEntry.status).toBe('succeeded');
      expect(newEntry.canUndo).toBe(true);
      expect(
        ex.listAudit().some((e) => e.executionId === newEntry.executionId),
      ).toBe(true);
      const undone = await ex.undo(newEntry.executionId);
      expect(undone.status).toBe('undone');
      const restored = createInboxActionExecutor(
        mkDeps({
          auditFilePath: fp,
          maxAuditEntries: 4,
          maxSuppressionEntries: 4,
        }),
      );
      expect(
        restored.isAutopilotSuppressed({
          workspaceId: 'ws-1',
          sessionId: 'sess-new',
          eventId: 'evt-new',
          eventVersion: 'ver-1',
        }),
      ).toBe(true);
      fs.rmSync(fp, { force: true });
    }
  });

  it('fails undo closed when the audit dir is unwritable, keeps it retryable, and protects after a successful retry', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-undo-ro-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const unarchive = vi.fn(ok);
    const ex = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp, unarchiveSession: unarchive }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    expect(e1.status).toBe('succeeded');

    fs.chmodSync(dir, 0o555);
    try {
      await expect(ex.undo(e1.executionId)).rejects.toMatchObject({
        status: 502,
      });
      expect(unarchive).not.toHaveBeenCalled();
      expect(ex.listAudit()[0]).toMatchObject({
        status: 'succeeded',
        canUndo: true,
      });
      const disk = JSON.parse(fs.readFileSync(fp, 'utf8'));
      expect(disk.entries[0].status).toBe('succeeded');
      expect(disk.suppressions ?? []).toHaveLength(0);
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    const undone = await ex.undo(e1.executionId);
    expect(undone.status).toBe('undone');
    expect(unarchive).toHaveBeenCalledTimes(1);
    const restored = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp, unarchiveSession: vi.fn(ok) }),
    );
    expect(
      restored.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
  });

  it('keeps session-level suppression lifted after manual re-archive even when history evicts the success', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-lift-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const mkEx = () =>
      createInboxActionExecutor(
        mkDeps({
          auditFilePath: fp,
          maxAuditEntries: 200,
          maxSuppressionEntries: 200,
          archiveSession: vi.fn(async (_rt: unknown, sessionId: string) =>
            sessionId.startsWith('other-')
              ? { ok: false as const, reason: 'locked' }
              : { ok: true as const },
          ),
        }),
      );
    const ex = mkEx();
    ex.registerCandidates([
      c('a1', 's1', { source: 'autopilot', eventId: 'evt-1' }),
    ]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    await ex.undo(e1.executionId);
    const newTarget = {
      workspaceId: 'ws-1',
      sessionId: 's1',
      eventId: 'evt-2',
      eventVersion: 'ver-1',
    };
    expect(ex.isAutopilotSuppressed(newTarget)).toBe(true);

    ex.registerCandidates([
      c('a2', 's1', { source: 'manual', eventId: 'evt-2' }),
    ]);
    await ex.execute({ actionIds: ['a2'], confirmed: true });
    expect(ex.isAutopilotSuppressed(newTarget)).toBe(false);

    for (let i = 0; i < 200; i++) {
      ex.registerCandidates([
        c(`f-${i}`, `other-${i}`, {
          source: 'autopilot',
          eventId: `evt-f-${i}`,
        }),
      ]);
      await ex.execute({ actionIds: [`f-${i}`], confirmed: true });
    }
    expect(ex.isAutopilotSuppressed(newTarget)).toBe(false);
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);

    const restored = mkEx();
    expect(restored.isAutopilotSuppressed(newTarget)).toBe(false);
    expect(
      restored.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
  });

  it('keeps other sessions protected when a full-capacity undo fails to recover', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-cap-recover-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
        unarchiveSession: vi.fn(async (_rt: unknown, sid: string) =>
          sid === 'sess-200'
            ? { ok: false as const, reason: 'locked' }
            : { ok: true as const },
        ),
      }),
    );
    for (let i = 0; i < 200; i++) {
      ex.registerCandidates([
        c(`u-${i}`, `sess-${i}`, { source: 'autopilot', eventId: `evt-${i}` }),
      ]);
      const [e] = await ex.execute({ actionIds: [`u-${i}`], confirmed: true });
      await ex.undo(e.executionId);
    }
    ex.registerCandidates([
      c('a200', 'sess-200', { source: 'autopilot', eventId: 'evt-200' }),
    ]);
    const [e200] = await ex.execute({ actionIds: ['a200'], confirmed: true });
    const target0 = {
      workspaceId: 'ws-1',
      sessionId: 'sess-0',
      eventId: 'evt-0',
      eventVersion: 'ver-1',
    };
    expect(ex.isAutopilotSuppressed(target0)).toBe(true);
    await expect(ex.undo(e200.executionId)).rejects.toMatchObject({
      status: 409,
    });
    expect(ex.isAutopilotSuppressed(target0)).toBe(true);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).suppressions).toHaveLength(
      200,
    );
    const restored = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
      }),
    );
    expect(restored.isAutopilotSuppressed(target0)).toBe(true);
  });

  it('keeps protection intact when the pending undo write fails at full capacity', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-cap-write-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
      }),
    );
    for (let i = 0; i < 200; i++) {
      ex.registerCandidates([
        c(`u-${i}`, `sess-${i}`, { source: 'autopilot', eventId: `evt-${i}` }),
      ]);
      const [e] = await ex.execute({ actionIds: [`u-${i}`], confirmed: true });
      await ex.undo(e.executionId);
    }
    ex.registerCandidates([
      c('a200', 'sess-200', { source: 'autopilot', eventId: 'evt-200' }),
    ]);
    const [e200] = await ex.execute({ actionIds: ['a200'], confirmed: true });
    const target0 = {
      workspaceId: 'ws-1',
      sessionId: 'sess-0',
      eventId: 'evt-0',
      eventVersion: 'ver-1',
    };
    fs.chmodSync(dir, 0o555);
    try {
      await expect(ex.undo(e200.executionId)).rejects.toMatchObject({
        status: 502,
      });
      expect(ex.isAutopilotSuppressed(target0)).toBe(true);
      expect(JSON.parse(fs.readFileSync(fp, 'utf8')).suppressions).toHaveLength(
        200,
      );
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    const undone = await ex.undo(e200.executionId);
    expect(undone.status).toBe('undone');
  });

  it('allows retry after restart while recovery is still in progress', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-pending-restart-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => {
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    const target = {
      workspaceId: 'ws-1',
      sessionId: 's1',
      eventId: 'evt-1',
      eventVersion: 'ver-1',
    };
    const undoPromise = ex.undo(e1.executionId);
    const disk = JSON.parse(fs.readFileSync(fp, 'utf8'));
    expect(disk.pending).toHaveLength(1);
    expect(
      disk.entries.find(
        (e: { executionId: string }) => e.executionId === e1.executionId,
      ).status,
    ).toBe('succeeded');

    const restored = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => ({ ok: true as const })),
      }),
    );
    const restoredEntry = restored
      .listAudit()
      .find((e) => e.executionId === e1.executionId);
    expect(restoredEntry?.status).toBe('succeeded');
    expect(restoredEntry?.canUndo).toBe(true);
    expect(restored.isAutopilotSuppressed(target)).toBe(true);
    const retried = await restored.undo(e1.executionId);
    expect(retried.status).toBe('undone');
    resolveGate();
    await undoPromise;
  });

  it('rejects retrying a superseded pending undo after a manual re-archive', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-superseded-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const unarchiveCalls: string[] = [];
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async (_rt: unknown, sid: string) => {
          unarchiveCalls.push(sid);
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    const undoPromise = ex.undo(e1.executionId);
    fs.chmodSync(dir, 0o555);
    resolveGate();
    await expect(undoPromise).rejects.toMatchObject({ status: 502 });
    fs.chmodSync(dir, 0o755);
    expect(unarchiveCalls).toHaveLength(1);

    ex.registerCandidates([
      c('a2', 's1', { source: 'manual', eventId: 'evt-2' }),
    ]);
    const [e2] = await ex.execute({ actionIds: ['a2'], confirmed: true });
    expect(e2.canUndo).toBe(true);
    const before = unarchiveCalls.length;
    await expect(ex.undo(e1.executionId)).rejects.toMatchObject({
      status: 409,
    });
    expect(unarchiveCalls).toHaveLength(before);

    const restored = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => ({ ok: true as const })),
      }),
    );
    expect(
      restored.listAudit().find((e) => e.executionId === e1.executionId)
        ?.canUndo,
    ).toBe(false);
    await expect(restored.undo(e1.executionId)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('keeps a pending undo visible and retryable after history rotation and restart', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-rotate-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
        unarchiveSession: vi.fn(async () => {
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    const undoPromise = ex.undo(e1.executionId);
    for (let i = 0; i < 200; i++) {
      ex.registerCandidates([
        c(`o-${i}`, `other-${i}`, {
          source: 'autopilot',
          eventId: `evt-o-${i}`,
        }),
      ]);
      await ex.execute({ actionIds: [`o-${i}`], confirmed: true });
    }
    expect(ex.listAudit().some((e) => e.executionId === e1.executionId)).toBe(
      true,
    );
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);

    const restored = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
        unarchiveSession: vi.fn(async () => ({ ok: true as const })),
      }),
    );
    expect(
      restored.listAudit().some((e) => e.executionId === e1.executionId),
    ).toBe(true);
    const retried = await restored.undo(e1.executionId);
    expect(retried.status).toBe('undone');
    resolveGate();
    await undoPromise;
  });

  it('durably supersedes a pending undo before a new archive in both writability timings', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-supersede-durable-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const unarchiveCalls: string[] = [];
    const unarchive = vi.fn(async (_rt: unknown, sid: string) => {
      unarchiveCalls.push(sid);
      await gate;
      return { ok: true as const };
    });
    const ex = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp, unarchiveSession: unarchive }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    const undoPromise = ex.undo(e1.executionId);
    fs.chmodSync(dir, 0o555);
    resolveGate();
    await expect(undoPromise).rejects.toMatchObject({ status: 502 });
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(1);

    // Writability restored before the manual re-archive: the supersession is
    // durable, so the old id stays dead after restart.
    fs.chmodSync(dir, 0o755);
    ex.registerCandidates([
      c('a2', 's1', { source: 'manual', eventId: 'evt-2' }),
    ]);
    const [e2] = await ex.execute({ actionIds: ['a2'], confirmed: true });
    expect(e2.status).toBe('succeeded');
    expect(e2.canUndo).toBe(true);
    const disk = JSON.parse(fs.readFileSync(fp, 'utf8'));
    expect(disk.pending).toHaveLength(0);
    expect(
      disk.entries.find(
        (e: { executionId: string }) => e.executionId === e1.executionId,
      ).status,
    ).toBe('undone');
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's1',
        eventId: 'evt-2',
        eventVersion: 'ver-1',
      }),
    ).toBe(false);
    const callsBefore = unarchiveCalls.length;
    const restored = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp, unarchiveSession: unarchive }),
    );
    await expect(restored.undo(e1.executionId)).rejects.toMatchObject({
      status: 409,
    });
    expect(unarchiveCalls).toHaveLength(callsBefore);

    // Writability restored only after the re-archive attempt: the archive
    // fails closed, the pending stays retryable, and a later retry confirms.
    const dir2 = fs.mkdtempSync(join(tmpdir(), 'inbox-supersede-ro-'));
    tempDirs.push(dir2);
    const fp2 = join(dir2, 'audit.json');
    let resolveGate2!: () => void;
    const gate2 = new Promise<void>((r) => {
      resolveGate2 = r;
    });
    const ex2 = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp2,
        unarchiveSession: vi.fn(async () => {
          await gate2;
          return { ok: true as const };
        }),
      }),
    );
    ex2.registerCandidates([c('b1', 's1', { source: 'autopilot' })]);
    const [f1] = await ex2.execute({ actionIds: ['b1'], confirmed: true });
    const undoPromise2 = ex2.undo(f1.executionId);
    fs.chmodSync(dir2, 0o555);
    resolveGate2();
    await expect(undoPromise2).rejects.toMatchObject({ status: 502 });
    ex2.registerCandidates([
      c('b2', 's1', { source: 'manual', eventId: 'evt-2' }),
    ]);
    const [f2] = await ex2.execute({ actionIds: ['b2'], confirmed: true });
    expect(f2.status).toBe('failed');
    expect(JSON.parse(fs.readFileSync(fp2, 'utf8')).pending).toHaveLength(1);
    fs.chmodSync(dir2, 0o755);
    const restored2 = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp2, unarchiveSession: vi.fn(ok) }),
    );
    const retried = await restored2.undo(f1.executionId);
    expect(retried.status).toBe('undone');
    expect(JSON.parse(fs.readFileSync(fp2, 'utf8')).pending).toHaveLength(0);
    restored2.registerCandidates([
      c('b3', 's1', { source: 'manual', eventId: 'evt-3' }),
    ]);
    const [f3] = await restored2.execute({
      actionIds: ['b3'],
      confirmed: true,
    });
    expect(f3.status).toBe('succeeded');
    expect(f3.canUndo).toBe(true);
    await expect(restored2.undo(f1.executionId)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('a failed undo retry keeps a pre-existing pending intent and suppression', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-retry-pending-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => {
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    ex.registerCandidates([c('a1', 's1', { source: 'autopilot' })]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    const undoPromise = ex.undo(e1.executionId);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(1);
    const target = {
      workspaceId: 'ws-1',
      sessionId: 's1',
      eventId: 'evt-1',
      eventVersion: 'ver-1',
    };
    const busy = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => ({
          ok: false as const,
          reason: 'locked',
        })),
      }),
    );
    await expect(busy.undo(e1.executionId)).rejects.toMatchObject({
      status: 409,
    });
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(1);
    expect(busy.isAutopilotSuppressed(target)).toBe(true);
    const control = createInboxActionExecutor(
      mkDeps({ auditFilePath: fp, unarchiveSession: vi.fn(ok) }),
    );
    const retried = await control.undo(e1.executionId);
    expect(retried.status).toBe('undone');
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(0);
    resolveGate();
    await undoPromise;
  });

  it('pending undos do not consume the normal history cap and reject new pending slots when full', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-pending-cap-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 3,
        maxSuppressionEntries: 3,
        unarchiveSession: vi.fn(async () => {
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    const pendingExecIds: string[] = [];
    const undoPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 3; i++) {
      ex.registerCandidates([
        c(`p-${i}`, `s-${i}`, { source: 'autopilot', eventId: `evt-p-${i}` }),
      ]);
      const [e] = await ex.execute({ actionIds: [`p-${i}`], confirmed: true });
      pendingExecIds.push(e.executionId);
      undoPromises.push(ex.undo(e.executionId));
    }
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(3);
    const restoredUnarchive = vi.fn(ok);
    const restored = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 3,
        maxSuppressionEntries: 3,
        unarchiveSession: restoredUnarchive,
      }),
    );
    restored.registerCandidates([
      c('new-1', 's-new', { source: 'manual', eventId: 'evt-new' }),
    ]);
    const [newEntry] = await restored.execute({
      actionIds: ['new-1'],
      confirmed: true,
    });
    expect(newEntry.status).toBe('succeeded');
    expect(newEntry.canUndo).toBe(true);
    expect(
      restored.listAudit().some((e) => e.executionId === newEntry.executionId),
    ).toBe(true);
    const diskBefore = JSON.parse(fs.readFileSync(fp, 'utf8'));
    expect(
      diskBefore.entries.some(
        (e: { executionId: string }) => e.executionId === newEntry.executionId,
      ),
    ).toBe(true);
    expect(diskBefore.pending).toHaveLength(3);

    // Queue is at capacity (3/3): starting a 4th pending undo must fail closed
    // with 503 before touching the session and keep all 3 existing pendings intact.
    await expect(restored.undo(newEntry.executionId)).rejects.toMatchObject({
      status: 503,
    });
    expect(restoredUnarchive).not.toHaveBeenCalled();
    const diskAfter503 = JSON.parse(fs.readFileSync(fp, 'utf8'));
    expect(
      diskAfter503.pending.map((p: { executionId: string }) => p.executionId),
    ).toEqual([...pendingExecIds].reverse());
    for (let i = 0; i < 3; i++) {
      expect(
        restored.isAutopilotSuppressed({
          workspaceId: 'ws-1',
          sessionId: `s-${i}`,
          eventId: `evt-p-${i}`,
          eventVersion: 'ver-1',
        }),
      ).toBe(true);
    }

    // Retrying an existing pending ID still succeeds when at capacity and frees a slot.
    const retriedExisting = await restored.undo(pendingExecIds[0]!);
    expect(retriedExisting.status).toBe('undone');
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(2);

    // Now the new archive can be undone cleanly.
    const undone = await restored.undo(newEntry.executionId);
    expect(undone.status).toBe('undone');
    resolveGate();
    await Promise.all(undoPromises);
  });

  it('fails closed without archiving when supersession recovery returns not ok', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-supersede-unarchive-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const ex1 = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        unarchiveSession: vi.fn(async () => {
          await gate;
          return { ok: true as const };
        }),
      }),
    );
    ex1.registerCandidates([
      c('a-1', 's-1', { source: 'autopilot', eventId: 'evt-1' }),
    ]);
    const [e1] = await ex1.execute({ actionIds: ['a-1'], confirmed: true });
    const undoPromise = ex1.undo(e1.executionId);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(1);

    const archiveSession = vi.fn(ok);
    const ex2 = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        archiveSession,
        unarchiveSession: vi.fn(async () => ({
          ok: false as const,
          reason: 'Session "s-1" is being archived or unarchived; retry later.',
        })),
      }),
    );
    ex2.registerCandidates([
      c('a-2', 's-1', { source: 'manual', eventId: 'evt-2' }),
    ]);
    const [rearchive] = await ex2.execute({
      actionIds: ['a-2'],
      confirmed: true,
    });
    expect(rearchive.status).toBe('failed');
    expect(rearchive.detail).toContain('retry later');
    expect(archiveSession).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(1);
    expect(
      ex2.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's-1',
        eventId: 'evt-2',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
    resolveGate();
    await undoPromise;
  });

  it('restores trimmed suppression tombstone and lifts when confirmed undo commit write fails', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-single-write-revert-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    let clock = 1000;
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 5,
        maxSuppressionEntries: 1,
        now: () => ++clock,
      }),
    );
    // Fill suppression cap with s-old and record a session lift on s-old.
    ex.registerCandidates([
      c('old-1', 's-old', { source: 'autopilot', eventId: 'evt-old-1' }),
    ]);
    const [old1] = await ex.execute({ actionIds: ['old-1'], confirmed: true });
    await ex.undo(old1.executionId);
    ex.registerCandidates([
      c('old-2', 's-old', { source: 'manual', eventId: 'evt-old-2' }),
    ]);
    await ex.execute({ actionIds: ['old-2'], confirmed: true });
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's-old',
        eventId: 'evt-old-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 's-old',
        eventId: 'evt-old-3',
        eventVersion: 'ver-1',
      }),
    ).toBe(false);

    // Archive s-new, then make dir read-only during unarchiveSession so the
    // pending write succeeds while commitConfirmedUndo's single write throws 502.
    ex.registerCandidates([
      c('new-1', 's-new', { source: 'autopilot', eventId: 'evt-new-1' }),
    ]);
    const [new1] = await ex.execute({ actionIds: ['new-1'], confirmed: true });
    const failingCommit = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        // Cap 1 trims reloaded normal history down to just `new-1`, so the two
        // assertions below can only pass when the trimmed tombstone and the
        // prior session lift are both restored by the failed-commit rollback.
        maxAuditEntries: 1,
        maxSuppressionEntries: 1,
        now: () => ++clock,
        unarchiveSession: vi.fn(async () => {
          fs.chmodSync(dir, 0o500);
          return { ok: true as const };
        }),
      }),
    );
    try {
      await expect(failingCommit.undo(new1.executionId)).rejects.toMatchObject({
        status: 502,
      });
      // Both s-old's original event tombstone and its session lift must survive the revert.
      expect(
        failingCommit.isAutopilotSuppressed({
          workspaceId: 'ws-1',
          sessionId: 's-old',
          eventId: 'evt-old-1',
          eventVersion: 'ver-1',
        }),
      ).toBe(true);
      expect(
        failingCommit.isAutopilotSuppressed({
          workspaceId: 'ws-1',
          sessionId: 's-old',
          eventId: 'evt-old-3',
          eventVersion: 'ver-1',
        }),
      ).toBe(false);
      // s-new stays suppressed via pending.
      expect(
        failingCommit.isAutopilotSuppressed({
          workspaceId: 'ws-1',
          sessionId: 's-new',
          eventId: 'evt-new-1',
          eventVersion: 'ver-1',
        }),
      ).toBe(true);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  it('restore keeps pending entries from an oversized snapshot', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-oversized-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const mkEntry = (
      executionId: string,
      sessionId: string,
      executedAt: number,
    ) => ({
      executionId,
      actionId: `a-${executionId}`,
      kind: 'archive_session',
      workspaceId: 'ws-1',
      sessionId,
      eventId: `evt-${executionId}`,
      eventVersion: 'ver-1',
      title: 'Archive session',
      status: 'succeeded',
      executedAt,
      canUndo: true,
      source: 'autopilot',
    });
    const entries: Array<ReturnType<typeof mkEntry>> = [];
    for (let i = 0; i < 200; i++) {
      entries.push(mkEntry(`exec-${i}`, `s-${i}`, 2000 - i));
    }
    entries.push(mkEntry('exec-pending', 's-pending', 1));
    fs.writeFileSync(
      fp,
      JSON.stringify({
        version: 1,
        entries,
        suppressions: [],
        lifts: [],
        pending: [entries[entries.length - 1]],
      }),
    );
    fs.chmodSync(fp, 0o600);
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        maxAuditEntries: 200,
        maxSuppressionEntries: 200,
        unarchiveSession: vi.fn(ok),
      }),
    );
    expect(ex.listAudit()).toHaveLength(201);
    expect(ex.listAudit().some((e) => e.executionId === 'exec-pending')).toBe(
      true,
    );
    const retried = await ex.undo('exec-pending');
    expect(retried.status).toBe('undone');
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).pending).toHaveLength(0);
  });

  it('keeps indexed isAutopilotSuppressed consistent across equal-timestamp archive, undo, lift, and re-undo transitions', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-idx-tiebreak-'));
    tempDirs.push(dir);
    const fp = join(dir, 'audit.json');
    const ex = createInboxActionExecutor(
      mkDeps({
        auditFilePath: fp,
        now: () => 5000,
      }),
    );
    const t1 = {
      workspaceId: 'ws-1',
      sessionId: 's-tie',
      eventId: 'evt-1',
      eventVersion: 'ver-1',
    };
    const t2 = { ...t1, eventId: 'evt-2', eventVersion: 'ver-2' };
    expect(ex.isAutopilotSuppressed(t1)).toBe(false);

    ex.registerCandidates([
      c('a1', 's-tie', { source: 'autopilot', eventId: 'evt-1' }),
    ]);
    const [e1] = await ex.execute({ actionIds: ['a1'], confirmed: true });
    expect(ex.isAutopilotSuppressed(t1)).toBe(false);

    await ex.undo(e1.executionId);
    expect(ex.isAutopilotSuppressed(t1)).toBe(true);
    expect(ex.isAutopilotSuppressed(t2)).toBe(true);

    // Manual re-archive at the exact same timestamp lifts session-level suppression
    // while keeping the undone event version protected.
    ex.registerCandidates([
      c('a2', 's-tie', { source: 'manual', eventId: 'evt-2' }),
    ]);
    const [e2] = await ex.execute({ actionIds: ['a2'], confirmed: true });
    expect(ex.isAutopilotSuppressed(t1)).toBe(true);
    expect(ex.isAutopilotSuppressed(t2)).toBe(false);

    // Same-timestamp tie-break: reload a compatibility snapshot without `lifts`
    // so the lifted short-circuit is gone and only the newest-entry ordering
    // decides. With equal executedAt, the earlier `succeeded` (a2, newest entry)
    // must win over the older `undone` record for a fresh event version.
    const snapshot = JSON.parse(fs.readFileSync(fp, 'utf8'));
    delete snapshot.lifts;
    const legacyFp = join(dir, 'audit-legacy.json');
    fs.writeFileSync(legacyFp, JSON.stringify(snapshot));
    fs.chmodSync(legacyFp, 0o600);
    const legacy = createInboxActionExecutor(
      mkDeps({ auditFilePath: legacyFp, now: () => 5000 }),
    );
    expect(legacy.isAutopilotSuppressed(t1)).toBe(true);
    expect(
      legacy.isAutopilotSuppressed({
        ...t1,
        eventId: 'evt-3',
        eventVersion: 'v3',
      }),
    ).toBe(false);

    // Re-undoing at the same timestamp restores session-level suppression.
    await ex.undo(e2.executionId);
    expect(ex.isAutopilotSuppressed(t2)).toBe(true);
    expect(
      ex.isAutopilotSuppressed({ ...t1, eventId: 'evt-3', eventVersion: 'v3' }),
    ).toBe(true);
  });
});
