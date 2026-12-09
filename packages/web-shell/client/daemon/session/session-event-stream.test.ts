/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  getSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import {
  clearSessionEventStream,
  isSessionEventStreamLive,
  restartSessionEventStream,
  waitForSessionEventStreamReconnect,
  type SessionEventStreamHandle,
} from './session-event-stream.js';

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
