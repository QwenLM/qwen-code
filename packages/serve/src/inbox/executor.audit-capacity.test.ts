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
