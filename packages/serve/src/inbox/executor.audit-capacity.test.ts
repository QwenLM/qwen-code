/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createInboxActionExecutor,
  type InboxActionCandidate,
  type InboxAuditEntry,
  type InboxExecutorDeps,
} from './executor.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

it('keeps multi-event undo suppression restorable at default capacity', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-1234567890abc' };
  const deps: InboxExecutorDeps<{ workspaceId: string }> = {
    auditFilePath,
    getTrustedRuntime: () => runtime,
    isEventVersionCurrent: () => true,
    isSessionIdle: async () => true,
    hasActivePrWatch: async () => false,
    archiveSession: async () => ({ ok: true as const }),
    unarchiveSession: async () => ({ ok: true as const }),
    dispatchPrompt: async () => ({ ok: true as const }),
    now: () => 10_000,
  };
  const ex = createInboxActionExecutor(deps);
  const eventId = (n: number) => n.toString(16).padStart(64, '0').repeat(4);
  const first = {
    actionId: '',
    sessionId: '',
    refs: [] as Array<{ eventId: string; eventVersion: string }>,
  };
  for (let i = 0; i < 100; i++) {
    const sessionId = randomUUID();
    const actionId = randomUUID();
    const refs = Array.from({ length: 17 }, (_, j) => ({
      eventId: eventId(i * 17 + j + 1),
      eventVersion: randomUUID(),
    }));
    if (i === 0) {
      first.actionId = actionId;
      first.sessionId = sessionId;
      first.refs = refs;
    }
    const candidate: InboxActionCandidate = {
      actionId,
      kind: 'archive_session',
      workspaceId: runtime.workspaceId,
      sessionId,
      eventId: refs[0]!.eventId,
      eventVersion: refs[0]!.eventVersion,
      mergedEvents: refs.slice(1),
      source: 'autopilot',
      title: 'Archive merged session after verified PR cleanup',
      reason: 'Verified',
      issuedAt: 10_000,
    };
    let entry: InboxAuditEntry | undefined;
    await ex.withTargetLock(
      runtime.workspaceId,
      sessionId,
      actionId,
      async (doArchive) => {
        entry = await doArchive(
          candidate,
          () => true,
          () => {},
        );
      },
    );
    expect(entry?.status).toBe('succeeded');
    await ex.undo(entry!.executionId);
  }
  expect(fs.statSync(auditFilePath).size).toBeGreaterThan(1024 * 1024);

  const restarted = createInboxActionExecutor(deps);
  expect(restarted.archiveProof(first.actionId)?.status).toBe('undone');
  for (const ref of first.refs) {
    expect(
      restarted.isAutopilotSuppressed({
        workspaceId: runtime.workspaceId,
        sessionId: first.sessionId,
        eventId: ref.eventId,
        eventVersion: ref.eventVersion,
      }),
    ).toBe(true);
  }
  let reserve = false;
  const probe: InboxActionCandidate = {
    actionId: randomUUID(),
    kind: 'archive_session',
    workspaceId: runtime.workspaceId,
    sessionId: first.sessionId,
    eventId: randomUUID(),
    eventVersion: randomUUID(),
    mergedEvents: first.refs.slice(1),
    source: 'autopilot',
    title: 'Archive',
    reason: 'Verified',
    issuedAt: 10_000,
  };
  const archiveSession = vi.fn(async () => ({ ok: true as const }));
  const restartedWithSpy = createInboxActionExecutor({
    ...deps,
    archiveSession,
  });
  await restartedWithSpy.withTargetLock(
    runtime.workspaceId,
    probe.sessionId,
    probe.actionId,
    async (doArchive) => {
      expect(
        await doArchive(
          probe,
          () => {
            reserve = true;
            return true;
          },
          () => {},
        ),
      ).toBeUndefined();
    },
  );
  expect(reserve).toBe(false);
  expect(archiveSession).not.toHaveBeenCalled();
});

const bigPad = (tag: string) => (tag + '\u0001'.repeat(256)).slice(0, 256);
function bigCandidate(
  workspaceId: string,
  index: number,
  sessionId: string = randomUUID(),
  actionId: string = randomUUID(),
): InboxActionCandidate {
  const refs = Array.from({ length: 17 }, (_, j) => ({
    eventId: bigPad(`e-${index}-${j}-`),
    eventVersion: bigPad(`v-${index}-${j}-`),
  }));
  return {
    actionId,
    kind: 'archive_session',
    workspaceId,
    sessionId,
    eventId: refs[0]!.eventId,
    eventVersion: refs[0]!.eventVersion,
    mergedEvents: refs.slice(1),
    source: 'autopilot',
    title: 'Archive',
    reason: 'Verified',
    issuedAt: 10_000,
  };
}
function bigDeps(
  auditFilePath: string,
  runtime: { workspaceId: string },
  archiveSession: InboxExecutorDeps<{ workspaceId: string }>['archiveSession'],
): InboxExecutorDeps<{ workspaceId: string }> {
  return {
    auditFilePath,
    maxAuditEntries: 128,
    maxSuppressionEntries: 1,
    getTrustedRuntime: () => runtime,
    isEventVersionCurrent: () => true,
    isSessionIdle: async () => true,
    hasActivePrWatch: async () => false,
    archiveSession,
    unarchiveSession: async () => ({ ok: true as const }),
    dispatchPrompt: async () => ({ ok: true as const }),
    now: () => 10_000,
  };
}

it('rejects a second concurrent target archive when in-flight reservation fills capacity', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-concurrent-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-1234567890abc' };
  let moves = 0;
  let gateActive = false;
  let releaseGate!: () => void;
  let enteredFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enteredFirst = resolve;
  });
  const deps = bigDeps(auditFilePath, runtime, async () => {
    moves++;
    if (gateActive && moves === 1) {
      enteredFirst();
      await gate;
    }
    return { ok: true as const };
  });
  const ex = createInboxActionExecutor(deps);
  for (let i = 0; i < 18; i++) {
    const candidate = bigCandidate(runtime.workspaceId, i);
    let entry: InboxAuditEntry | undefined;
    await ex.withTargetLock(
      runtime.workspaceId,
      candidate.sessionId,
      candidate.actionId,
      async (doArchive) => {
        entry = await doArchive(
          candidate,
          () => true,
          () => {},
        );
      },
    );
    expect(entry?.status).toBe('succeeded');
  }
  moves = 0;
  gateActive = true;
  const first = bigCandidate(runtime.workspaceId, 100);
  const second = bigCandidate(runtime.workspaceId, 101);
  const firstDone = ex.withTargetLock(
    runtime.workspaceId,
    first.sessionId,
    first.actionId,
    async (doArchive) => {
      await doArchive(
        first,
        () => true,
        () => {},
      );
    },
  );
  await entered;
  const reserveSecond = vi.fn(() => true);
  let error: unknown;
  await ex.withTargetLock(
    runtime.workspaceId,
    second.sessionId,
    second.actionId,
    async (doArchive) => {
      try {
        await doArchive(second, reserveSecond, () => {});
      } catch (e) {
        error = e;
      }
    },
  );
  releaseGate();
  await firstDone;
  expect(String(error)).toContain('Audit snapshot exceeds capacity');
  expect(reserveSecond).not.toHaveBeenCalled();
  expect(moves).toBe(1);
  expect(ex.listAudit()).toHaveLength(19);
  expect(createInboxActionExecutor(deps).listAudit()).toHaveLength(19);
});

it('re-archives the same target at capacity by demoting its prior entry and keeps multibyte detail', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-rearchive-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-1234567890abc' };
  const archiveSession = vi.fn(async () => ({
    ok: true as const,
    maintenanceError: '汉'.repeat(200),
  }));
  const deps = bigDeps(auditFilePath, runtime, archiveSession);
  const ex = createInboxActionExecutor(deps);
  const opened: Array<{ sessionId: string; actionId: string }> = [];
  for (let i = 0; i < 19; i++) {
    const candidate = bigCandidate(runtime.workspaceId, i);
    opened.push({
      sessionId: candidate.sessionId,
      actionId: candidate.actionId,
    });
    let entry: InboxAuditEntry | undefined;
    await ex.withTargetLock(
      runtime.workspaceId,
      candidate.sessionId,
      candidate.actionId,
      async (doArchive) => {
        entry = await doArchive(
          candidate,
          () => true,
          () => {},
        );
      },
    );
    expect(entry?.status).toBe('succeeded');
    expect(entry?.detail).toHaveLength(200);
  }
  const fresh = bigCandidate(runtime.workspaceId, 100);
  const reserveFresh = vi.fn(() => true);
  let error: unknown;
  await ex.withTargetLock(
    runtime.workspaceId,
    fresh.sessionId,
    fresh.actionId,
    async (doArchive) => {
      try {
        await doArchive(fresh, reserveFresh, () => {});
      } catch (e) {
        error = e;
      }
    },
  );
  expect(String(error)).toContain('Audit snapshot exceeds capacity');
  expect(reserveFresh).not.toHaveBeenCalled();

  const target = opened[0]!;
  const again = bigCandidate(runtime.workspaceId, 101, target.sessionId);
  let reArchived: InboxAuditEntry | undefined;
  await ex.withTargetLock(
    runtime.workspaceId,
    again.sessionId,
    again.actionId,
    async (doArchive) => {
      reArchived = await doArchive(
        again,
        () => true,
        () => {},
      );
    },
  );
  expect(reArchived?.status).toBe('succeeded');
  expect(reArchived?.detail).toHaveLength(200);
  expect(
    ex.listAudit().find((e) => e.actionId === target.actionId)?.canUndo,
  ).toBe(false);
  expect(fs.statSync(auditFilePath).size).toBeLessThanOrEqual((128 + 3) * 8192);
  const restarted = createInboxActionExecutor(deps);
  expect(restarted.listAudit()).toHaveLength(ex.listAudit().length);
});

it('allows undo at snapshot capacity by evicting the oldest non-pending entry', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-undo-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-1234567890abc' };
  const deps = bigDeps(auditFilePath, runtime, async () => ({
    ok: true as const,
  }));
  const ex = createInboxActionExecutor(deps);
  const entries: InboxAuditEntry[] = [];
  for (let i = 0; i < 19; i++) {
    const candidate = bigCandidate(runtime.workspaceId, i);
    let entry: InboxAuditEntry | undefined;
    await ex.withTargetLock(
      runtime.workspaceId,
      candidate.sessionId,
      candidate.actionId,
      async (doArchive) => {
        entry = await doArchive(
          candidate,
          () => true,
          () => {},
        );
      },
    );
    entries.push(entry!);
  }
  const snapshot = JSON.parse(fs.readFileSync(auditFilePath, 'utf8'));
  snapshot.entries.push({
    ...snapshot.entries[0],
    executionId: randomUUID(),
    actionId: randomUUID(),
    sessionId: randomUUID(),
    executedAt: 9999,
  });
  fs.writeFileSync(auditFilePath, JSON.stringify(snapshot), { mode: 0o600 });
  const reopened = createInboxActionExecutor(deps);
  const target = reopened
    .listAudit()
    .find((entry) => entry.actionId === entries[0]!.actionId);
  expect(target?.canUndo).toBe(true);
  const undone = await reopened.undo(target!.executionId);
  expect(undone.status).toBe('undone');
  expect(fs.statSync(auditFilePath).size).toBeLessThanOrEqual((128 + 3) * 8192);
  expect(
    createInboxActionExecutor(deps).archiveProof(target!.actionId)?.status,
  ).toBe('undone');
});

it('rejects over-capacity archive before reserve and archiveSession when all entries remain undoable', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-pre-reserve-cap-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-pre-reserve-cap' };
  const archiveSession = vi.fn(async () => ({ ok: true as const }));
  const deps: InboxExecutorDeps<{ workspaceId: string }> = {
    auditFilePath,
    maxAuditEntries: 128,
    maxSuppressionEntries: 1,
    getTrustedRuntime: () => runtime,
    isEventVersionCurrent: () => true,
    isSessionIdle: async () => true,
    hasActivePrWatch: async () => false,
    archiveSession,
    unarchiveSession: async () => ({ ok: true as const }),
    dispatchPrompt: async () => ({ ok: true as const }),
    now: () => 10_000,
  };
  const ex = createInboxActionExecutor(deps);
  const pad256 = (tag: string) => tag.padEnd(256, 'x');
  let succeeded = 0;
  let overflowed = false;
  const reserve = vi.fn(() => true);
  for (let i = 0; i < 128; i++) {
    const sessionId = randomUUID();
    const actionId = randomUUID();
    const refs = Array.from({ length: 17 }, (_, j) => ({
      eventId: pad256(`e-${i}-${j}-`),
      eventVersion: pad256(`v-${i}-${j}-`),
    }));
    const candidate: InboxActionCandidate = {
      actionId,
      kind: 'archive_session',
      workspaceId: runtime.workspaceId,
      sessionId,
      eventId: refs[0]!.eventId,
      eventVersion: refs[0]!.eventVersion,
      mergedEvents: refs.slice(1),
      source: 'autopilot',
      title: 'Archive',
      reason: 'Verified',
      issuedAt: 10_000,
    };
    try {
      await ex.withTargetLock(
        runtime.workspaceId,
        sessionId,
        actionId,
        async (doArchive) => {
          const entry = await doArchive(candidate, reserve, () => {});
          expect(entry?.status).toBe('succeeded');
          succeeded++;
        },
      );
    } catch (error) {
      expect(String(error)).toContain('Audit snapshot exceeds capacity');
      overflowed = true;
      break;
    }
  }
  expect(overflowed).toBe(true);
  expect(succeeded).toBeGreaterThan(0);
  expect(reserve).toHaveBeenCalledTimes(succeeded);
  expect(archiveSession).toHaveBeenCalledTimes(succeeded);
  expect(ex.listAudit()).toHaveLength(succeeded);
  expect(createInboxActionExecutor(deps).listAudit()).toHaveLength(succeeded);
});

it('caches archiveProof across unchanged file stats and invalidates on write or removal', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-proof-cache-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'ws-cache' };
  const deps: InboxExecutorDeps<{ workspaceId: string }> = {
    auditFilePath,
    getTrustedRuntime: () => runtime,
    isEventVersionCurrent: () => true,
    isSessionIdle: async () => true,
    hasActivePrWatch: async () => false,
    archiveSession: async () => ({ ok: true as const }),
    unarchiveSession: async () => ({ ok: true as const }),
    dispatchPrompt: async () => ({ ok: true as const }),
    now: () => 10_000,
  };
  const ex = createInboxActionExecutor(deps);
  let entry: InboxAuditEntry | undefined;
  await ex.withTargetLock(
    runtime.workspaceId,
    's1',
    'act-1',
    async (doArchive) => {
      entry = await doArchive(
        {
          actionId: 'act-1',
          kind: 'archive_session',
          workspaceId: runtime.workspaceId,
          sessionId: 's1',
          eventId: 'e1',
          eventVersion: 'v1',
          source: 'autopilot',
          title: 'Archive',
          reason: 'Verified',
          issuedAt: 10_000,
        },
        () => true,
        () => {},
      );
    },
  );
  expect(entry?.status).toBe('succeeded');
  const parseSpy = vi.spyOn(JSON, 'parse');
  try {
    expect(ex.archiveProof('act-1')?.status).toBe('succeeded');
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(ex.archiveProof('act-1')?.status).toBe('succeeded');
    expect(ex.archiveProof('missing')).toBeUndefined();
    expect(parseSpy).toHaveBeenCalledTimes(1);

    await ex.undo(entry!.executionId);
    expect(ex.archiveProof('act-1')?.status).toBe('undone');
    expect(parseSpy).toHaveBeenCalledTimes(2);

    fs.rmSync(auditFilePath);
    expect(ex.archiveProof('act-1')).toBeUndefined();
  } finally {
    parseSpy.mockRestore();
  }
});

function nearCapacitySnapshotEntries() {
  const make = (index: number, refLength: number) => {
    const pad = (value: string) =>
      (value + 'x'.repeat(refLength)).slice(0, refLength);
    return {
      executionId: randomUUID(),
      actionId: randomUUID(),
      kind: 'archive_session',
      workspaceId: `w-${index}`,
      sessionId: randomUUID(),
      eventId: pad(`ee-${index}`),
      eventVersion: pad(`vv-${index}`),
      mergedEvents: Array.from({ length: 16 }, (_, j) => ({
        eventId: pad(`e-${index}-${j}`),
        eventVersion: pad(`v-${index}-${j}`),
      })),
      title: 'Archive',
      status: 'succeeded',
      executedAt: 1000,
      canUndo: true,
      source: 'autopilot',
    };
  };
  return [
    ...Array.from({ length: 111 }, (_, index) => make(index, 256)),
    make(111, 225),
  ];
}

it('pins the worst-case detail probe width at a compact candidate boundary', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-probe-width-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'w-compact' };
  fs.writeFileSync(
    auditFilePath,
    JSON.stringify({ version: 1, entries: nearCapacitySnapshotEntries() }),
    { mode: 0o600 },
  );
  const archiveSession = vi.fn(async () => ({
    ok: true as const,
    maintenanceError: '\ud800'.repeat(200),
  }));
  const deps = bigDeps(auditFilePath, runtime, archiveSession);
  const ex = createInboxActionExecutor(deps);
  expect(ex.listAudit()).toHaveLength(112);
  const candidate: InboxActionCandidate = {
    actionId: 'a',
    kind: 'archive_session',
    workspaceId: runtime.workspaceId,
    sessionId: 's',
    eventId: 'e',
    eventVersion: 'v',
    source: 'autopilot',
    title: 'Archive',
    reason: 'Verified',
    issuedAt: 10_000,
  };
  const reserve = vi.fn(() => true);
  let error: unknown;
  await ex.withTargetLock(
    runtime.workspaceId,
    candidate.sessionId,
    candidate.actionId,
    async (doArchive) => {
      try {
        await doArchive(candidate, reserve, () => {});
      } catch (e) {
        error = e;
      }
    },
  );
  expect(String(error)).toContain('Audit snapshot exceeds capacity');
  expect(reserve).not.toHaveBeenCalled();
  expect(archiveSession).not.toHaveBeenCalled();
  expect(ex.listAudit()).toHaveLength(112);
  expect(createInboxActionExecutor(deps).listAudit()).toHaveLength(112);
});

it('leaves in-memory history unchanged when a strict capacity write fails', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-capacity-write-fail-'));
  dirs.push(dir);
  const auditFilePath = join(dir, 'audit.json');
  const runtime = { workspaceId: 'w-compact' };
  fs.writeFileSync(
    auditFilePath,
    JSON.stringify({ version: 1, entries: nearCapacitySnapshotEntries() }),
    { mode: 0o600 },
  );
  const deps = bigDeps(auditFilePath, runtime, async () => ({
    ok: true as const,
  }));
  const ex = createInboxActionExecutor(deps);
  const before = ex.listAudit();
  expect(before).toHaveLength(112);
  fs.chmodSync(dir, 0o500);
  try {
    await expect(ex.undo(before[0]!.executionId)).rejects.toThrow();
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  expect(ex.listAudit()).toHaveLength(112);
  expect(
    JSON.parse(fs.readFileSync(auditFilePath, 'utf8')).entries,
  ).toHaveLength(112);
});
