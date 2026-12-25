// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';
import { freshSecondaryAttentionSessions } from '../components/sidebar/sidebar-workspace-priority';
function query(
  workspaceCwd: string,
  routeKind: SessionCatalogQuery['routeKind'] = 'legacy',
): SessionCatalogQuery {
  return {
    routeKind,
    workspaceCwd,
    options: { pageSize: 1000, archiveState: 'active' },
  };
}
type LiveSession = Parameters<SessionCatalogStore['applyLiveState']>[1][number];
const live = (
  sessionId: string,
  extra: Partial<LiveSession> = {},
): LiveSession => ({
  sessionId,
  clientCount: 0,
  hasActivePrompt: false,
  isWaitingForPermission: false,
  isWaitingForUserQuestion: false,
  ...extra,
});
const waiting = (sessionId = 'wait') =>
  live(sessionId, { isWaitingForPermission: true });
describe('SessionCatalogStore (live-state applied stamp)', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;
  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    store = new SessionCatalogStore({
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient);
  });
  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });
  async function loadPage(
    target: SessionCatalogQuery,
    sessions: LiveSession[],
  ): Promise<void> {
    vi.setSystemTime(1_000_000);
    legacy.mockResolvedValue({ sessions });
    await store.loadOnce(target);
  }
  it('R9-1: stamps liveStateAppliedAt on an agreeing live-state pass so a retained waiting page stays fresh across a reopen', async () => {
    const target = query('/work');
    const row = waiting();
    await loadPage(target, [row]);
    expect(store.getSnapshot(target).updatedAt).toBe(1_000_000);
    // Reopening advances the visible boundary past the commit stamp.
    vi.setSystemTime(2_000_000);
    vi.setSystemTime(2_000_500);
    store.applyLiveState('/work', [row]);
    const snapshot = store.getSnapshot(target);
    expect(snapshot.liveStateAppliedAt).toBe(2_000_500);
    // The waiting row must still certify attention after the reopen.
    expect(
      freshSecondaryAttentionSessions([snapshot], 2_000_000).map(
        (session) => session.sessionId,
      ),
    ).toEqual(['wait']);
  });
  it('M7: stamps liveStateAppliedAt on a mutating pass too, not only an agreeing one', async () => {
    const target = query('/work');
    const row = live('row');
    await loadPage(target, [row]);
    expect(store.getSnapshot(target).liveStateAppliedAt).toBeUndefined();
    // The mutating writer must stamp too, like the agreeing writer.
    vi.setSystemTime(2_000_000);
    store.applyLiveState('/work', [{ ...row, isWaitingForPermission: true }]);
    const snapshot = store.getSnapshot(target);
    expect(snapshot.page?.sessions[0].isWaitingForPermission).toBe(true);
    expect(snapshot.liveStateAppliedAt).toBe(2_000_000);
  });
  it('advances liveStateAppliedAt in place and wakes once when an agreeing pass flips a page stale->fresh', async () => {
    const freshTarget = query('/work-fresh');
    const row = live('row');
    await loadPage(freshTarget, [row]);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(freshTarget, listener);
    const before = store.getSnapshot(freshTarget);
    expect(before.liveStateAppliedAt).toBeUndefined();
    vi.setSystemTime(2_000_000);
    store.applyLiveState('/work-fresh', [row]);
    // Same reference advances in place without waking subscribers.
    expect(store.getSnapshot(freshTarget)).toBe(before);
    expect(before.liveStateAppliedAt).toBe(2_000_000);
    expect(listener).not.toHaveBeenCalled();
    vi.setSystemTime(2_000_500);
    store.applyLiveState('/work-fresh', [row]);
    expect(store.getSnapshot(freshTarget)).toBe(before);
    expect(before.liveStateAppliedAt).toBe(2_000_500);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
    const target = query('/work');
    const waitRow = waiting();
    await loadPage(target, [waitRow]);
    const flipListener = vi.fn();
    const unsubscribeFlip = store.subscribe(target, flipListener);
    const stale = store.getSnapshot(target);
    // Reopen after commit: the flip pass publishes once so consumers re-check.
    store.noteStatusSurfaceVisible(2_000_000);
    vi.setSystemTime(2_000_500);
    store.applyLiveState('/work', [waitRow]);
    // This pass is the one that re-certifies the page: publish it so the
    // consumer re-checks freshness instead of waiting for an unrelated render.
    expect(flipListener).toHaveBeenCalledTimes(1);
    const flipped = store.getSnapshot(target);
    expect(flipped).not.toBe(stale);
    expect(flipped.liveStateAppliedAt).toBe(2_000_500);
    expect(
      freshSecondaryAttentionSessions([flipped], 2_000_000).map(
        (session) => session.sessionId,
      ),
    ).toEqual(['wait']);
    // Later agreeing passes only advance in place and stay silent.
    vi.setSystemTime(2_001_000);
    store.applyLiveState('/work', [waitRow]);
    expect(flipListener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target)).toBe(flipped);
    expect(flipped.liveStateAppliedAt).toBe(2_001_000);
    unsubscribeFlip();
  });
});
