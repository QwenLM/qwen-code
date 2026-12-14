/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WS_A, makeBridge, makeChannel } from './internal/testUtils.js';

describe('AcpSessionBridge.reconcileSessionPrs', () => {
  it('merges fresher sidecar snapshots into an already-bound live session without bumping catalog revision', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const stale = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
      source: 'create' as const,
      activity: {
        observedAt: '2026-12-14T00:00:00.000Z',
        commentsObservedAt: '2026-12-14T00:00:00.000Z',
        headSha: '1'.repeat(40),
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
        unresolvedReviewThreads: 3,
      },
    };
    bridge.seedSessionPrs?.(session.sessionId, [stale]);
    const revBefore = bridge.getSessionCatalogVersion().revision;

    const fresh = {
      ...stale,
      headRefName: 'feat/ops',
      baseRefName: 'main',
      activity: {
        observedAt: '2026-12-14T03:30:00.000Z',
        commentsObservedAt: '2026-12-14T03:30:00.000Z',
        headSha: '2'.repeat(40),
        checks: 'passing' as const,
      },
    };
    bridge.reconcileSessionPrs?.(session.sessionId, [fresh]);

    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([fresh]);
    expect(bridge.getSessionCatalogVersion().revision).toBe(revBefore);

    // Older sidecar must never regress the fresher in-memory snapshot.
    bridge.reconcileSessionPrs?.(session.sessionId, [stale]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([fresh]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('protects unpersisted updateSessionMetadata writes from empty tombstones until setSessionPrs confirms persistence', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const bound = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr: bound });

    // Before persistence completes (setSessionPrs not yet called), an empty
    // sidecar tombstone on disk must not wipe the in-memory bind.
    bridge.reconcileSessionPrs?.(session.sessionId, []);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([bound]);

    // Once setSessionPrs confirms persistence (even when identical to live),
    // a subsequent explicit empty tombstone clears the binding.
    bridge.setSessionPrs?.(session.sessionId, [bound]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([bound]);
    bridge.reconcileSessionPrs?.(session.sessionId, []);
    expect(bridge.getSessionSummary(session.sessionId).prs).toBeUndefined();

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('keeps seedSessionPrs no-op when live bindings already exist', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const bound = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open' as const,
    };
    bridge.seedSessionPrs?.(session.sessionId, [bound]);
    bridge.seedSessionPrs?.(session.sessionId, [
      { ...bound, state: 'merged' as const },
    ]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([bound]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });
});
