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
  resolvePendingPermissionInStore,
} from './accepted-permissions.js';
import {
  clearSessionEventStream,
  isSessionEventStreamLive,
  restartSessionEventStream,
  waitForSessionEventStreamReconnect,
  type SessionEventStreamHandle,
} from './session-event-stream.js';
import {
  getSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';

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

  it('clears state per session without disturbing sibling sessions', () => {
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

    tracker.clearSession('session-a');
    expect(tracker.reconcile('session-a', storeA)).toBe(0);
    expect(tracker.reconcile('session-b', storeB)).toBe(1);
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

describe('session-event-stream helpers', () => {
  it('checks liveness and restarts live or backoff streams appropriately', () => {
    const liveCtrl = new AbortController();
    const handle: SessionEventStreamHandle = {
      sessionId: 'session-1',
      controller: liveCtrl,
      restartRequested: false,
    };
    expect(isSessionEventStreamLive(handle, 'session-1')).toBe(true);
    expect(isSessionEventStreamLive(handle, 'session-2')).toBe(false);
    expect(isSessionEventStreamLive(undefined, 'session-1')).toBe(false);

    const reconnectAbort = new AbortController();
    restartSessionEventStream({
      sessionId: 'session-1',
      eventStream: handle,
      restartEventStreamOnPrompt: false,
      currentSessionId: 'session-1',
      reconnectAbort,
    });
    expect(liveCtrl.signal.aborted).toBe(false);
    expect(reconnectAbort.signal.aborted).toBe(false);

    restartSessionEventStream({
      sessionId: 'session-1',
      eventStream: handle,
      restartEventStreamOnPrompt: true,
      currentSessionId: 'session-1',
      reconnectAbort,
    });
    expect(handle.restartRequested).toBe(true);
    expect(liveCtrl.signal.aborted).toBe(true);

    restartSessionEventStream({
      sessionId: 'session-1',
      eventStream: undefined,
      restartEventStreamOnPrompt: false,
      currentSessionId: 'session-1',
      reconnectAbort,
    });
    expect(reconnectAbort.signal.aborted).toBe(true);
  });

  it('clears the active stream handle and resets workflow mode sync for the owning session', () => {
    const owner = { sessionId: 'session-1' } as never;
    const handle: SessionEventStreamHandle = {
      sessionId: 'session-1',
      controller: new AbortController(),
      restartRequested: false,
    };
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: handle,
    };
    const sessionConfigGeneration: SessionConfigSyncMap = new WeakMap();
    const initialState = getSessionConfigSync(sessionConfigGeneration, owner);
    const setConnection = vi.fn();

    clearSessionEventStream({
      eventStream: handle,
      eventStreamRef,
      configStreamOwner: owner,
      sessionRef: { current: owner },
      sessionConfigGeneration,
      setConnection,
    });

    expect(eventStreamRef.current).toBeUndefined();
    expect(getSessionConfigSync(sessionConfigGeneration, owner)).not.toBe(
      initialState,
    );
    expect(setConnection).toHaveBeenCalledTimes(1);
  });

  it('wakes a reconnect backoff wait immediately when reconnectAbortRef or effectSignal aborts', async () => {
    const effectCtrl = new AbortController();
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: undefined,
    };

    const firstWait = waitForSessionEventStreamReconnect(
      1,
      { reconnectDelayMs: 60_000, maxReconnectDelayMs: 60_000 },
      effectCtrl.signal,
      reconnectAbortRef,
    );
    expect(reconnectAbortRef.current).toBeDefined();
    restartSessionEventStream({
      sessionId: 'session-1',
      eventStream: undefined,
      restartEventStreamOnPrompt: false,
      currentSessionId: 'session-1',
      reconnectAbort: reconnectAbortRef.current,
    });
    await expect(firstWait).resolves.toBeUndefined();

    const secondWait = waitForSessionEventStreamReconnect(
      2,
      { reconnectDelayMs: 60_000, maxReconnectDelayMs: 60_000 },
      effectCtrl.signal,
      reconnectAbortRef,
    );
    effectCtrl.abort();
    await expect(secondWait).resolves.toBeUndefined();
  });
});
