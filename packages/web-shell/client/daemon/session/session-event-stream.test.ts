/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  getSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import {
  abortSessionEventStream,
  clearSessionEventStream,
  createSessionEventStreamControls,
  detachDaemonSessionBestEffort,
  isSessionEventStreamLive,
  registerSessionPageHideRelease,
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

  it('aborts scoped or unscoped streams cleanly, clears restartRequested, and cancels backoff when unscoped', () => {
    const streamCtrl = new AbortController();
    const handle: SessionEventStreamHandle = {
      sessionId: 'session-1',
      controller: streamCtrl,
      restartRequested: true,
    };
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: handle,
    };
    const reconnectAbort = new AbortController();
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: reconnectAbort,
    };

    expect(
      abortSessionEventStream({
        eventStreamRef,
        reconnectAbortRef,
        sessionId: 'other-session',
      }),
    ).toBe(false);
    expect(streamCtrl.signal.aborted).toBe(false);
    expect(reconnectAbort.signal.aborted).toBe(false);
    expect(eventStreamRef.current).toBe(handle);

    expect(
      abortSessionEventStream({
        eventStreamRef,
        reconnectAbortRef,
        sessionId: 'session-1',
      }),
    ).toBe(true);
    expect(handle.restartRequested).toBe(false);
    expect(streamCtrl.signal.aborted).toBe(true);
    expect(eventStreamRef.current).toBeUndefined();
    expect(reconnectAbort.signal.aborted).toBe(false);

    const streamCtrl2 = new AbortController();
    const handle2: SessionEventStreamHandle = {
      sessionId: 'session-2',
      controller: streamCtrl2,
      restartRequested: true,
    };
    eventStreamRef.current = handle2;
    const controls = createSessionEventStreamControls({
      eventStreamRef,
      reconnectAbortRef,
      sessionRef: { current: undefined },
      restartEventStreamOnPrompt: false,
    });
    controls.abortEventStream();
    expect(handle2.restartRequested).toBe(false);
    expect(streamCtrl2.signal.aborted).toBe(true);
    expect(eventStreamRef.current).toBeUndefined();
    expect(reconnectAbort.signal.aborted).toBe(true);
    expect(reconnectAbortRef.current).toBeUndefined();
  });

  describe('detachDaemonSessionBestEffort & registerSessionPageHideRelease', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('detaches adapter-owned sessions via session.detach and daemon sessions via keepalive POST', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ status: 204 });
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const adapterOwned = new WeakSet<DaemonSessionClient>();
      const adapterDetach = vi
        .fn()
        .mockRejectedValueOnce(new Error('adapter detach boom'));
      const adapterSession = {
        sessionId: 'standalone-1',
        clientId: 'client-standalone',
        detach: adapterDetach,
      } as unknown as DaemonSessionClient;
      adapterOwned.add(adapterSession);

      detachDaemonSessionBestEffort({
        session: adapterSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
        warnOnFailure: true,
      });
      await Promise.resolve();
      expect(adapterDetach).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        '[DaemonSessionProvider] detach failed:',
        expect.any(Error),
      );

      const daemonSession = {
        sessionId: 'sess-1',
        clientId: 'client-1',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;
      detachDaemonSessionBestEffort({
        session: daemonSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
      });
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:4170/session/sess-1/detach',
        expect.objectContaining({ method: 'POST', keepalive: true }),
      );

      // Missing clientId or baseUrl must no-op cleanly.
      fetchMock.mockClear();
      detachDaemonSessionBestEffort({
        session: { sessionId: 'sess-2' } as unknown as DaemonSessionClient,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
      });
      detachDaemonSessionBestEffort({
        session: daemonSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: undefined,
        token: 'tok',
      });
      await Promise.resolve();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('ignores persisted bfcache pagehide and aborts + detaches once on terminal pagehide', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ status: 204 });
      vi.stubGlobal('fetch', fetchMock);

      const streamCtrl = new AbortController();
      const reconnectCtrl = new AbortController();
      const effectCtrl = new AbortController();
      const session = {
        sessionId: 'sess-active',
        clientId: 'client-active',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;
      const restored = {
        sessionId: 'sess-restored',
        clientId: 'client-restored',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;
      const sessionRef: { current: DaemonSessionClient | undefined } = {
        current: session,
      };
      const eventStreamRef: { current: SessionEventStreamHandle | undefined } =
        {
          current: {
            sessionId: 'sess-active',
            controller: streamCtrl,
            restartRequested: true,
          },
        };
      const reconnectAbortRef: { current: AbortController | undefined } = {
        current: reconnectCtrl,
      };
      const effectAbortRef: { current: AbortController | undefined } = {
        current: effectCtrl,
      };
      const pendingSessionLoadRef: {
        current: { restoredSession?: DaemonSessionClient } | undefined;
      } = {
        current: { restoredSession: restored },
      };

      const unregister = registerSessionPageHideRelease({
        sessionRef,
        eventStreamRef,
        reconnectAbortRef,
        effectAbortRef,
        pendingSessionLoadRef,
        adapterOwnedSessions: new WeakSet(),
        baseUrl: 'http://localhost:4170',
        token: 'tok',
      });

      try {
        // bfcache freeze must not abort or detach.
        window.dispatchEvent(
          Object.assign(new Event('pagehide'), { persisted: true }),
        );
        await Promise.resolve();
        expect(streamCtrl.signal.aborted).toBe(false);
        expect(reconnectCtrl.signal.aborted).toBe(false);
        expect(effectCtrl.signal.aborted).toBe(false);
        expect(sessionRef.current).toBe(session);
        expect(pendingSessionLoadRef.current?.restoredSession).toBe(restored);
        expect(fetchMock).not.toHaveBeenCalled();

        // Terminal pagehide aborts stream/backoff/effect and detaches both restored and active sessions.
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(streamCtrl.signal.aborted).toBe(true);
        expect(reconnectCtrl.signal.aborted).toBe(true);
        expect(effectCtrl.signal.aborted).toBe(true);
        expect(eventStreamRef.current).toBeUndefined();
        expect(sessionRef.current).toBeUndefined();
        expect(pendingSessionLoadRef.current?.restoredSession).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledWith(
          'http://localhost:4170/session/sess-restored/detach',
          expect.objectContaining({ method: 'POST', keepalive: true }),
        );
        expect(fetchMock).toHaveBeenCalledWith(
          'http://localhost:4170/session/sess-active/detach',
          expect.objectContaining({ method: 'POST', keepalive: true }),
        );

        // Repeated pagehide must not double-detach.
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        unregister();
      }
    });
  });
});
