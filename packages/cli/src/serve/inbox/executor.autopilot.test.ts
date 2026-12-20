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
});
