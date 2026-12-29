/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createInboxActionExecutor,
  type InboxActionCandidate,
  type InboxExecutorDeps,
} from './executor.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

it('persists mergedEvents for undo suppression across manual re-archive and restart', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-merged-'));
  dirs.push(dir);
  const archiveSession = vi.fn(async () => ({ ok: true as const }));
  const runtime = { workspaceId: 'ws-1' };
  const deps: InboxExecutorDeps<{ workspaceId: string }> = {
    auditFilePath: join(dir, 'audit.json'),
    getTrustedRuntime: () => runtime,
    isEventVersionCurrent: () => true,
    isSessionIdle: async () => true,
    hasActivePrWatch: async () => false,
    archiveSession,
    unarchiveSession: async () => ({ ok: true as const }),
    dispatchPrompt: async () => ({ ok: true as const }),
    now: () => 10_000,
  };
  const merged = [{ eventId: 'evt-b', eventVersion: 'v2' }];
  const cand = (
    actionId: string,
    eventId: string,
    eventVersion: string,
    source: 'manual' | 'autopilot',
  ): InboxActionCandidate => ({
    actionId,
    kind: 'archive_session',
    workspaceId: 'ws-1',
    sessionId: 's1',
    eventId,
    eventVersion,
    ...(source === 'autopilot' ? { mergedEvents: merged } : {}),
    source,
    title: 'Archive',
    reason: 'Merged',
    issuedAt: 10_000,
  });
  const ex1 = createInboxActionExecutor(deps);
  ex1.registerCandidates([cand('auto-m', 'evt-a', 'v1', 'autopilot')]);
  const [r1] = await ex1.execute({ actionIds: ['auto-m'], confirmed: true });
  expect(r1.mergedEvents).toEqual(merged);
  await ex1.undo(r1.executionId);
  ex1.registerCandidates([cand('lift', 'evt-c', 'v3', 'manual')]);
  const [lift] = await ex1.execute({ actionIds: ['lift'], confirmed: true });
  expect(lift.status).toBe('succeeded');

  const ex2 = createInboxActionExecutor(deps);
  expect(
    ex2.isAutopilotSuppressed({
      workspaceId: 'ws-1',
      sessionId: 's1',
      eventId: 'evt-b',
      eventVersion: 'v2',
    }),
  ).toBe(true);
  archiveSession.mockClear();
  ex2.registerCandidates([cand('auto-m2', 'evt-d', 'v4', 'autopilot')]);
  const [r2] = await ex2.execute({ actionIds: ['auto-m2'], confirmed: true });
  expect(r2.status).toBe('skipped_stale');
  const reserve = vi.fn(() => true);
  await ex2.withTargetLock('ws-1', 's1', 'dec-m', async (doArchive) => {
    expect(
      await doArchive(
        cand('dec-m', 'evt-e', 'v5', 'autopilot'),
        reserve,
        () => {},
      ),
    ).toBeUndefined();
  });
  expect(reserve).not.toHaveBeenCalled();
  expect(archiveSession).not.toHaveBeenCalled();
  await ex2.withTargetLock('ws-1', 's1', 'dec-fresh', async (doArchive) => {
    const fresh = await doArchive(
      {
        ...cand('dec-fresh', 'evt-fresh', 'v6', 'autopilot'),
        mergedEvents: [{ eventId: 'evt-fresh-2', eventVersion: 'v7' }],
      },
      reserve,
      () => {},
    );
    expect(fresh?.status).toBe('succeeded');
  });
  expect(reserve).toHaveBeenCalledOnce();
});
