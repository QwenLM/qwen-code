/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  type DaemonEvent,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createAcceptedPermissionTracker,
  formatPermissionResponseOutcome,
  hasPendingPermissionInStore,
  isConsensusPermissionPolicy,
  resolvePendingPermissionInStore,
} from './accepted-permissions.js';

function createStoreWithPendingPermission(
  sessionId = 'session-1',
  requestId = 'perm-1',
) {
  const store = createDaemonTranscriptStore({ sessionId });
  store.dispatch({
    type: 'permission.request',
    sessionId,
    requestId,
    title: 'Ask user 1 question',
    options: [{ optionId: 'allow-once', name: 'Submit', kind: 'allow_once' }],
  });
  return store;
}

describe('accepted-permissions', () => {
  it('detects consensus permission mediation policy from daemon capabilities', () => {
    expect(isConsensusPermissionPolicy(undefined)).toBe(false);
    expect(
      isConsensusPermissionPolicy({
        v: 1,
        mode: 'http-bridge',
        features: [],
        modelServices: [],
      }),
    ).toBe(false);
    expect(
      isConsensusPermissionPolicy({
        v: 1,
        mode: 'http-bridge',
        features: [],
        modelServices: [],
        policy: { permission: 'first-responder' },
      }),
    ).toBe(false);
    expect(
      isConsensusPermissionPolicy({
        v: 1,
        mode: 'http-bridge',
        features: [],
        modelServices: [],
        policy: { permission: 'consensus' },
      }),
    ).toBe(true);
  });

  it('formats selected and cancelled permission outcomes to match normalizer output', () => {
    expect(
      formatPermissionResponseOutcome({
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      }),
    ).toBe('selected:allow-once');
    expect(
      formatPermissionResponseOutcome({
        outcome: { outcome: 'cancelled' },
      }),
    ).toBe('cancelled');
  });

  it('resolves a pending permission block once and skips already-resolved or missing requests', () => {
    const store = createStoreWithPendingPermission('session-1', 'perm-1');
    const dispatchSpy = vi.spyOn(store, 'dispatch');

    expect(hasPendingPermissionInStore(store, 'perm-1')).toBe(true);
    expect(hasPendingPermissionInStore(store, 'perm-missing')).toBe(false);

    expect(
      resolvePendingPermissionInStore(store, {
        sessionId: 'session-1',
        requestId: 'perm-missing',
        outcome: 'selected:allow-once',
      }),
    ).toBe(false);
    expect(dispatchSpy).not.toHaveBeenCalled();

    expect(
      resolvePendingPermissionInStore(store, {
        sessionId: 'session-1',
        requestId: 'perm-1',
        outcome: 'selected:allow-once',
        voterClientId: 'client-1',
      }),
    ).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: 'permission.resolved',
      requestId: 'perm-1',
      outcome: 'selected:allow-once',
      voterClientId: 'client-1',
    });
    expect(hasPendingPermissionInStore(store, 'perm-1')).toBe(false);

    // Subsequent reconcile is a no-op once already resolved.
    dispatchSpy.mockClear();
    expect(
      resolvePendingPermissionInStore(store, {
        sessionId: 'session-1',
        requestId: 'perm-1',
        outcome: 'selected:allow-once',
      }),
    ).toBe(false);
    expect(dispatchSpy).not.toHaveBeenCalled();

    // A later server-authoritative permission.resolved updates in place without duplicating blocks.
    store.dispatch({
      type: 'permission.resolved',
      requestId: 'perm-1',
      outcome: 'selected:allow-once',
      eventId: 42,
    });
    const permBlocks = store
      .getSnapshot()
      .blocks.filter(
        (b): b is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
          b.kind === 'permission',
      );
    expect(permBlocks).toHaveLength(1);
    expect(permBlocks[0]).toMatchObject({
      requestId: 'perm-1',
      resolved: 'selected:allow-once',
      eventId: 42,
    });
  });

  it('reconciles recorded permissions on stream drop and drains them', () => {
    const tracker = createAcceptedPermissionTracker();
    const store = createStoreWithPendingPermission('session-1', 'perm-1');

    expect(
      tracker.record({
        sessionId: 'session-1',
        requestId: 'perm-1',
        outcome: 'selected:allow-once',
      }),
    ).toBe(true);

    expect(tracker.reconcile('session-2', store)).toBe(0);
    expect(hasPendingPermissionInStore(store, 'perm-1')).toBe(true);

    expect(tracker.reconcile('session-1', store)).toBe(1);
    expect(hasPendingPermissionInStore(store, 'perm-1')).toBe(false);

    // Drained after reconcile.
    expect(tracker.reconcile('session-1', store)).toBe(0);
  });

  it('drops recorded entries when permission_resolved or permission_already_resolved arrives on SSE', () => {
    const tracker = createAcceptedPermissionTracker();
    const store = createStoreWithPendingPermission('session-1', 'perm-1');
    const dispatchSpy = vi.spyOn(store, 'dispatch');

    tracker.record({
      sessionId: 'session-1',
      requestId: 'perm-1',
      outcome: 'selected:allow-once',
    });
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'perm-1', outcome: { outcome: 'selected' } },
    } as DaemonEvent);

    expect(tracker.reconcile('session-1', store)).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();

    tracker.record({
      sessionId: 'session-1',
      requestId: 'perm-1',
      outcome: 'selected:allow-once',
    });
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_already_resolved',
      data: { requestId: 'perm-1', outcome: { outcome: 'selected' } },
    } as DaemonEvent);

    expect(tracker.reconcile('session-1', store)).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('does not reconcile consensus partial votes regardless of event vs HTTP response ordering', () => {
    const tracker = createAcceptedPermissionTracker();
    const store = createStoreWithPendingPermission('session-1', 'perm-1');
    store.dispatch({
      type: 'permission.request',
      sessionId: 'session-1',
      requestId: 'perm-2',
      title: 'Second consensus prompt',
      options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
    });

    // Order A: HTTP response recorded first, then SSE permission_partial_vote arrives.
    expect(
      tracker.record({
        sessionId: 'session-1',
        requestId: 'perm-1',
        outcome: 'selected:allow-once',
      }),
    ).toBe(true);
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-1', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    expect(tracker.isPartialVote('session-1', 'perm-1')).toBe(true);

    // Order B: SSE permission_partial_vote arrives BEFORE HTTP response resolves.
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-2', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    expect(
      tracker.record({
        sessionId: 'session-1',
        requestId: 'perm-2',
        outcome: 'selected:allow-once',
      }),
    ).toBe(false);
    expect(tracker.isPartialVote('session-1', 'perm-2')).toBe(true);

    expect(tracker.reconcile('session-1', store)).toBe(0);
    expect(hasPendingPermissionInStore(store, 'perm-1')).toBe(true);
    expect(hasPendingPermissionInStore(store, 'perm-2')).toBe(true);

    // Final resolution clears partial-vote memory.
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'perm-1', outcome: { outcome: 'selected' } },
    } as DaemonEvent);
    expect(tracker.isPartialVote('session-1', 'perm-1')).toBe(false);
  });

  it('tracks authoritative cancellations even after or ahead of permission_partial_vote frames', () => {
    const tracker = createAcceptedPermissionTracker();
    const store = createStoreWithPendingPermission(
      'session-1',
      'perm-cancel-1',
    );
    store.dispatch({
      type: 'permission.request',
      sessionId: 'session-1',
      requestId: 'perm-cancel-2',
      title: 'Delayed partial-vote race',
      options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
    });

    // Order A: partial_vote observed first, then authoritative cancel accepted.
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-cancel-1', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    expect(tracker.isPartialVote('session-1', 'perm-cancel-1')).toBe(true);
    expect(
      tracker.record({
        sessionId: 'session-1',
        requestId: 'perm-cancel-1',
        outcome: 'cancelled',
      }),
    ).toBe(true);
    expect(tracker.isPartialVote('session-1', 'perm-cancel-1')).toBe(false);

    // Order B: authoritative cancel recorded first, then an earlier in-flight
    // partial_vote arrives on the SSE socket before stream teardown.
    expect(
      tracker.record({
        sessionId: 'session-1',
        requestId: 'perm-cancel-2',
        outcome: 'cancelled',
      }),
    ).toBe(true);
    tracker.observeEvent('session-1', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-cancel-2', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    expect(tracker.isPartialVote('session-1', 'perm-cancel-2')).toBe(false);

    expect(tracker.reconcile('session-1', store)).toBe(2);
    expect(hasPendingPermissionInStore(store, 'perm-cancel-1')).toBe(false);
    expect(hasPendingPermissionInStore(store, 'perm-cancel-2')).toBe(false);
  });

  it('clears pending and partial-vote state per request and per session without disturbing siblings', () => {
    const tracker = createAcceptedPermissionTracker();
    const storeA = createStoreWithPendingPermission('session-a', 'perm-a');
    const storeB = createStoreWithPendingPermission('session-b', 'perm-b');

    tracker.record({
      sessionId: 'session-a',
      requestId: 'perm-a',
      outcome: 'selected:allow-once',
    });
    tracker.record({
      sessionId: 'session-b',
      requestId: 'perm-b',
      outcome: 'selected:allow-once',
    });
    tracker.observeEvent('session-a', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-a-partial', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    tracker.observeEvent('session-a', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-a-req', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);
    tracker.observeEvent('session-b', {
      v: 1,
      type: 'permission_partial_vote',
      data: { requestId: 'perm-b-partial', votesReceived: 1, votesNeeded: 1 },
    } as DaemonEvent);

    // Per-request clear removes only the targeted request.
    tracker.clearRequest('session-a', 'perm-a-req');
    expect(tracker.isPartialVote('session-a', 'perm-a-req')).toBe(false);
    expect(tracker.isPartialVote('session-a', 'perm-a-partial')).toBe(true);

    // Per-session clear removes both pending and partialVotes for session-a only.
    tracker.clearSession('session-a');
    expect(tracker.reconcile('session-a', storeA)).toBe(0);
    expect(tracker.isPartialVote('session-a', 'perm-a-partial')).toBe(false);
    expect(tracker.isPartialVote('session-b', 'perm-b-partial')).toBe(true);
    expect(tracker.reconcile('session-b', storeB)).toBe(1);

    // Global clear removes remaining partialVotes across all sessions.
    tracker.clearSession();
    expect(tracker.isPartialVote('session-b', 'perm-b-partial')).toBe(false);
  });

  it('clears only the departing session on effect cleanup without clobbering same-session reloads', () => {
    const tracker = createAcceptedPermissionTracker();
    const recordBoth = () => {
      tracker.record({
        sessionId: 'session-a',
        requestId: 'perm-a',
        outcome: 'selected:allow-once',
      });
      tracker.record({
        sessionId: 'session-b',
        requestId: 'perm-b',
        outcome: 'selected:allow-once',
      });
    };

    // Keep session on same-attachment effect restart.
    recordBoth();
    tracker.clearOnCleanup({
      sessionId: 'session-a',
      currentSessionId: 'session-a',
      ownsCurrentSession: true,
      ownsEmptyState: false,
      keepSession: true,
    });
    expect(
      tracker.reconcile(
        'session-a',
        createStoreWithPendingPermission('session-a', 'perm-a'),
      ),
    ).toBe(1);

    // Switching A -> B (actions already cleared sessionRef so ownsCurrentSession=false) clears A only.
    recordBoth();
    tracker.clearOnCleanup({
      sessionId: 'session-a',
      currentSessionId: 'session-b',
      ownsCurrentSession: false,
      ownsEmptyState: false,
      keepSession: false,
    });
    expect(
      tracker.reconcile(
        'session-a',
        createStoreWithPendingPermission('session-a', 'perm-a'),
      ),
    ).toBe(0);
    expect(
      tracker.reconcile(
        'session-b',
        createStoreWithPendingPermission('session-b', 'perm-b'),
      ),
    ).toBe(1);

    // Same-session reload replacement (different handle, same sessionId) must not clobber the new handle.
    recordBoth();
    tracker.clearOnCleanup({
      sessionId: 'session-a',
      currentSessionId: 'session-a',
      ownsCurrentSession: false,
      ownsEmptyState: false,
      keepSession: false,
    });
    expect(
      tracker.reconcile(
        'session-a',
        createStoreWithPendingPermission('session-a', 'perm-a'),
      ),
    ).toBe(1);

    // Empty-state cleanup clears all only when owning empty state.
    recordBoth();
    tracker.clearOnCleanup({
      sessionId: undefined,
      currentSessionId: 'session-b',
      ownsCurrentSession: false,
      ownsEmptyState: false,
      keepSession: false,
    });
    expect(
      tracker.reconcile(
        'session-b',
        createStoreWithPendingPermission('session-b', 'perm-b'),
      ),
    ).toBe(1);

    recordBoth();
    tracker.clearOnCleanup({
      sessionId: undefined,
      currentSessionId: undefined,
      ownsCurrentSession: false,
      ownsEmptyState: true,
      keepSession: false,
    });
    expect(
      tracker.reconcile(
        'session-a',
        createStoreWithPendingPermission('session-a', 'perm-a'),
      ),
    ).toBe(0);
    expect(
      tracker.reconcile(
        'session-b',
        createStoreWithPendingPermission('session-b', 'perm-b'),
      ),
    ).toBe(0);
  });
});
