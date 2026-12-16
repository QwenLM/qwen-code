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

describe('SessionCatalogStore (live-state applied stamp)', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    const client = {
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  it('R9-1: stamps liveStateAppliedAt on an agreeing live-state pass so a retained waiting page stays fresh across a reopen', async () => {
    const target = query('/work');
    vi.setSystemTime(1_000_000);
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'wait',
          workspaceCwd: '/work',
          clientCount: 0,
          hasActivePrompt: false,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
        },
      ],
    });
    await store.loadOnce(target);
    expect(store.getSnapshot(target).updatedAt).toBe(1_000_000);

    // Reopen the sidebar later; the visible-window boundary advances past the
    // page commit stamp.
    vi.setSystemTime(2_000_000);
    // An identical live-state payload mutates nothing, but the pass was applied.
    vi.setSystemTime(2_000_500);
    store.applyLiveState('/work', [
      {
        sessionId: 'wait',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);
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
    vi.setSystemTime(1_000_000);
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'row',
          workspaceCwd: '/work',
          clientCount: 0,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ],
    });
    await store.loadOnce(target);
    expect(store.getSnapshot(target).liveStateAppliedAt).toBeUndefined();

    // This pass changes the row, so it takes the mutating writer rather than
    // the agreeing one R9-1 pins. Both must stamp, or a row that started
    // waiting just before the visible window would leave its page stale.
    vi.setSystemTime(2_000_000);
    store.applyLiveState('/work', [
      {
        sessionId: 'row',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);
    const snapshot = store.getSnapshot(target);
    expect(snapshot.page?.sessions[0].isWaitingForPermission).toBe(true);
    expect(snapshot.liveStateAppliedAt).toBe(2_000_000);
  });

  it('advances liveStateAppliedAt in place without waking subscribers on an agreeing pass', async () => {
    const target = query('/work');
    vi.setSystemTime(1_000_000);
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'row',
          workspaceCwd: '/work',
          clientCount: 0,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ],
    });
    await store.loadOnce(target);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(target, listener);
    const before = store.getSnapshot(target);
    expect(before.liveStateAppliedAt).toBeUndefined();

    vi.setSystemTime(2_000_000);
    store.applyLiveState('/work', [
      {
        sessionId: 'row',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ]);
    // Same snapshot reference: no subscriber wake, and the stamp advanced
    // in place for readers that consult it on the next natural render.
    expect(store.getSnapshot(target)).toBe(before);
    expect(before.liveStateAppliedAt).toBe(2_000_000);
    expect(listener).not.toHaveBeenCalled();

    // A later agreeing pass stays on the same reference too.
    vi.setSystemTime(2_000_500);
    store.applyLiveState('/work', [
      {
        sessionId: 'row',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ]);
    expect(store.getSnapshot(target)).toBe(before);
    expect(before.liveStateAppliedAt).toBe(2_000_500);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('wakes subscribers once when an agreeing pass flips a page stale->fresh across the visible window', async () => {
    const target = query('/work');
    vi.setSystemTime(1_000_000);
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'wait',
          workspaceCwd: '/work',
          clientCount: 0,
          hasActivePrompt: false,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
        },
      ],
    });
    await store.loadOnce(target);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(target, listener);
    const before = store.getSnapshot(target);

    // The surface reopens after the page's commit stamp.
    store.noteStatusSurfaceVisible(2_000_000);
    vi.setSystemTime(2_000_500);
    const live = {
      sessionId: 'wait',
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: true,
      isWaitingForUserQuestion: false,
    };
    store.applyLiveState('/work', [live]);

    // This pass is the one that re-certifies the page: publish it so the
    // consumer re-checks freshness instead of waiting for an unrelated render.
    expect(listener).toHaveBeenCalledTimes(1);
    const flipped = store.getSnapshot(target);
    expect(flipped).not.toBe(before);
    expect(flipped.liveStateAppliedAt).toBe(2_000_500);
    expect(
      freshSecondaryAttentionSessions([flipped], 2_000_000).map(
        (session) => session.sessionId,
      ),
    ).toEqual(['wait']);

    // Subsequent agreeing passes remain fresh across the boundary, so they
    // only advance the stamp in place and stay silent.
    vi.setSystemTime(2_001_000);
    store.applyLiveState('/work', [live]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target)).toBe(flipped);
    expect(flipped.liveStateAppliedAt).toBe(2_001_000);
    unsubscribe();
  });
});
