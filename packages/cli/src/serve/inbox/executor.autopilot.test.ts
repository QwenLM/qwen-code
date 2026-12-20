/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createInboxActionExecutor,
  type InboxActionCandidate,
  type InboxExecutorDeps,
} from './executor.js';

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
      audit.some(
        (e) => e.executionId === okEntry.executionId && e.status === 'undone',
      ),
    ).toBe(true);
    expect(
      ex.isAutopilotSuppressed({
        workspaceId: 'ws-1',
        sessionId: 'sess-ok',
        eventId: 'evt-1',
        eventVersion: 'ver-1',
      }),
    ).toBe(true);
  });
});
