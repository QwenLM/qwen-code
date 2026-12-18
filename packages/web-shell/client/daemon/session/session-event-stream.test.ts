/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  getSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import {
  DaemonAvailability,
  registerDaemonAvailability,
  type DaemonAvailabilityState,
} from '../availability.js';
import {
  abortSessionEventStream,
  claimCreatedPanePageHideHandoff,
  clearSessionEventStream,
  createInFlightSessionGuard,
  createSessionEventStreamControls,
  createSessionPageHideState,
  detachDaemonSessionBestEffort,
  detachOutgoingSession,
  isReconnectSuperseded,
  isSessionEventStreamLive,
  registerCreatedPanePageHideHandoff,
  registerSessionPageHideRelease,
  restartSessionEventStream,
  waitForSessionEventStreamReconnect,
  type PageHidePendingLoad,
  type SessionEventStreamHandle,
} from './session-event-stream.js';

describe('session-event-stream helpers', () => {
  it('treats only an external takeover as superseding a reconnect runner', () => {
    const runner = { sessionId: 'session-1' } as unknown as DaemonSessionClient;
    const other = { sessionId: 'session-2' } as unknown as DaemonSessionClient;

    // Still owns the session: the reconnect must proceed.
    expect(isReconnectSuperseded(runner, runner)).toBe(false);
    // A switch moved the ref to another session.
    expect(isReconnectSuperseded(runner, other)).toBe(true);
    // A clear or pagehide emptied the ref while the runner still holds one.
    expect(isReconnectSuperseded(runner, undefined)).toBe(true);
    // A resync clears the runner's own session too, so it must still reconnect.
    expect(isReconnectSuperseded(undefined, undefined)).toBe(false);
    // The runner has not attached yet; nothing has superseded it.
    expect(isReconnectSuperseded(undefined, runner)).toBe(false);
  });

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
    const teardownRef = {
      current: createSessionPageHideState('http://localhost:4170', 'tok'),
    };
    const controls = createSessionEventStreamControls({
      eventStreamRef,
      reconnectAbortRef,
      sessionRef: { current: undefined },
      teardownRef,
      adapterOwnedSessions: new WeakSet(),
      restartEventStreamOnPrompt: false,
    });
    expect(controls.isPageHidden()).toBe(false);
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

    it('warns on a failed daemon detach only while the daemon is not known to be down', async () => {
      const baseUrl = 'http://localhost:4170';
      const token = 'tok-warn-gate';
      const availability = new DaemonAvailability(
        baseUrl,
        token,
        vi.fn().mockRejectedValue(new Error('detach POST failed')),
      );
      const unregister = registerDaemonAvailability(
        baseUrl,
        token,
        availability,
      );
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const session = {
        sessionId: 'sess-warn-gate',
        clientId: 'client-warn-gate',
      } as unknown as DaemonSessionClient;
      try {
        for (const [state, shouldWarn] of [
          ['available', true],
          ['unavailable', false],
          ['connecting', false],
        ] as const) {
          warnSpy.mockClear();
          availability.getSnapshot = () => state as DaemonAvailabilityState;
          const rejecting = vi
            .fn()
            .mockRejectedValue(new Error('detach POST failed'));
          vi.stubGlobal('fetch', rejecting);
          detachDaemonSessionBestEffort({
            session,
            adapterOwnedSessions: new WeakSet(),
            baseUrl,
            token,
            warnOnFailure: true,
          });
          await vi.waitFor(() => {
            expect(rejecting).toHaveBeenCalled();
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (shouldWarn) {
            expect(warnSpy).toHaveBeenCalledWith(
              '[DaemonSessionProvider] detach failed:',
              expect.any(Error),
            );
          } else {
            expect(warnSpy).not.toHaveBeenCalled();
          }
        }
      } finally {
        unregister();
        availability.dispose();
        warnSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it('detaches adapter-owned sessions via session.detach and daemon sessions via POST, both following the caller keepalive intent', async () => {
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

      // Live-page teardown (keepalive omitted) keeps the 0-arg session.detach()
      // call shape so adapter-owned sessions preserve their default timeout.
      detachDaemonSessionBestEffort({
        session: adapterSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
        warnOnFailure: true,
      });
      await Promise.resolve();
      expect(adapterDetach).toHaveBeenCalledOnce();
      expect(adapterDetach).toHaveBeenCalledWith();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        '[DaemonSessionProvider] detach failed:',
        expect.any(Error),
      );

      // Pagehide teardown (keepalive: true) forwards { keepalive: true } to
      // adapter-owned sessions while live-page teardown leaves keepalive unset.
      const sdkFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));
      const sdkClient = new DaemonClient({
        baseUrl: 'http://localhost:4170',
        token: 'tok',
        fetch: sdkFetch,
      });
      const realAdapterSession = new DaemonSessionClient({
        client: sdkClient,
        session: {
          sessionId: 'sa-real-1',
          workspaceCwd: '',
          attached: true,
          clientId: 'client-sa-real',
        },
      });
      adapterOwned.add(realAdapterSession);

      detachDaemonSessionBestEffort({
        session: realAdapterSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
      });
      await vi.waitFor(() => {
        expect(sdkFetch).toHaveBeenCalledTimes(1);
      });
      expect(sdkFetch.mock.calls[0]?.[0]).toBe(
        'http://localhost:4170/session/sa-real-1/detach',
      );
      expect(sdkFetch.mock.calls[0]?.[1]?.keepalive).toBeUndefined();

      detachDaemonSessionBestEffort({
        session: realAdapterSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
        keepalive: true,
      });
      await vi.waitFor(() => {
        expect(sdkFetch).toHaveBeenCalledTimes(2);
      });
      expect(sdkFetch.mock.calls[1]?.[0]).toBe(
        'http://localhost:4170/session/sa-real-1/detach',
      );
      expect(sdkFetch.mock.calls[1]?.[1]?.keepalive).toBe(true);
      expect(sdkFetch.mock.calls[1]?.[1]?.signal).toBeUndefined();

      const daemonSession = {
        sessionId: 'sess-1',
        clientId: 'client-1',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;
      // The non-adapter-owned fallback follows the same caller intent as the
      // adapter-owned branch above: live-page teardown keeps a normal fetch,
      // pagehide teardown asks for an unload-surviving one.
      detachDaemonSessionBestEffort({
        session: daemonSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
      });
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'http://localhost:4170/session/sess-1/detach',
      );
      expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
      expect(fetchMock.mock.calls[0]?.[1]?.keepalive).toBeUndefined();

      detachDaemonSessionBestEffort({
        session: daemonSession,
        adapterOwnedSessions: adapterOwned,
        baseUrl: 'http://localhost:4170',
        token: 'tok',
        keepalive: true,
      });
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        'http://localhost:4170/session/sess-1/detach',
      );
      expect(fetchMock.mock.calls[1]?.[1]?.keepalive).toBe(true);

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

    it('ignores persisted bfcache pagehide, settles pending load, releases in-flight and active sessions with updated endpoint, and never double-detaches', async () => {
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
      const inFlightSession = {
        sessionId: 'sess-inflight',
        clientId: 'client-inflight',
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
      const teardownRef = {
        current: createSessionPageHideState('http://localhost:4170', 'tok-old'),
      };
      teardownRef.current.effectAbort = effectCtrl;
      const adapterOwned = new WeakSet<DaemonSessionClient>();
      const creatingEndpoint = {
        baseUrl: 'http://localhost:4170',
        token: 'tok-old',
      };
      // The active and restored sessions were adopted against 4170/tok-old.
      const adoptionGuard = createInFlightSessionGuard(
        teardownRef.current,
        adapterOwned,
        creatingEndpoint,
      );
      for (const adopted of [session, restored]) {
        adoptionGuard.set(adopted);
        adoptionGuard.take(adopted);
      }
      const inFlightGuard = createInFlightSessionGuard(
        teardownRef.current,
        adapterOwned,
        creatingEndpoint,
      );

      const pendingReject = vi.fn();
      const pendingTimeout = setTimeout(() => {}, 60_000);
      const pendingSessionLoadRef: {
        current: PageHidePendingLoad | undefined;
      } = {
        current: {
          restoredSession: restored,
          timeout: pendingTimeout,
          reject: pendingReject,
        },
      };

      const unregister = registerSessionPageHideRelease({
        sessionRef,
        teardownRef,
        eventStreamRef,
        reconnectAbortRef,
        pendingSessionLoadRef,
        adapterOwnedSessions: adapterOwned,
      });

      try {
        // The host re-renders onto a different daemon BEFORE the in-flight
        // session is registered, so the recorded snapshot must not be the live
        // endpoint.
        teardownRef.current.baseUrl = 'http://localhost:4171';
        teardownRef.current.token = 'tok-new';
        inFlightGuard.set(inFlightSession);

        // bfcache freeze must not abort, settle pending load, or detach.
        window.dispatchEvent(
          Object.assign(new Event('pagehide'), { persisted: true }),
        );
        await Promise.resolve();
        expect(teardownRef.current.pageHidden).toBe(false);
        expect(streamCtrl.signal.aborted).toBe(false);
        expect(reconnectCtrl.signal.aborted).toBe(false);
        expect(effectCtrl.signal.aborted).toBe(false);
        expect(sessionRef.current).toBe(session);
        expect(teardownRef.current.inFlightSessions.has(inFlightSession)).toBe(
          true,
        );
        expect(pendingSessionLoadRef.current?.restoredSession).toBe(restored);
        expect(pendingReject).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();

        // Terminal pagehide aborts stream/backoff/effect, settles pending load, and detaches restored, in-flight, and active sessions.
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(teardownRef.current.pageHidden).toBe(true);
        expect(streamCtrl.signal.aborted).toBe(true);
        expect(reconnectCtrl.signal.aborted).toBe(true);
        expect(effectCtrl.signal.aborted).toBe(true);
        expect(eventStreamRef.current).toBeUndefined();
        expect(sessionRef.current).toBeUndefined();
        expect(teardownRef.current.inFlightSessions.size).toBe(0);
        expect(pendingSessionLoadRef.current).toBeUndefined();
        expect(pendingReject).toHaveBeenCalledOnce();
        expect((pendingReject.mock.calls[0]?.[0] as Error).name).toBe(
          'AbortError',
        );
        expect(fetchMock).toHaveBeenCalledTimes(3);
        // Every release goes to the endpoint that created the session, with
        // that endpoint's bearer token — never the live 4171/tok-new.
        for (const [sid, clientId] of [
          ['sess-inflight', 'client-inflight'],
          ['sess-restored', 'client-restored'],
          ['sess-active', 'client-active'],
        ]) {
          const call = fetchMock.mock.calls.find(
            ([url]) =>
              String(url) === `http://localhost:4170/session/${sid}/detach`,
          );
          expect(call, `detach for ${sid}`).toBeDefined();
          const init = call?.[1] as RequestInit;
          const headers = new Headers(init.headers);
          expect(init.method).toBe('POST');
          expect(init.keepalive).toBe(true);
          expect(headers.get('authorization')).toBe('Bearer tok-old');
          expect(headers.get('x-qwen-client-id')).toBe(clientId);
        }
        expect(
          fetchMock.mock.calls.filter(([url]) =>
            String(url).includes(':4171/'),
          ),
        ).toHaveLength(0);

        // Subsequent inFlight.release() or repeated pagehide must not double-detach.
        expect(inFlightGuard.release(inFlightSession)).toBe(false);
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } finally {
        clearTimeout(pendingTimeout);
        unregister();
      }
    });

    it('isolates overlapping in-flight effect guards so releasing one never leaks or detaches the other', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ status: 204 });
      vi.stubGlobal('fetch', fetchMock);

      const teardown = createSessionPageHideState(
        'http://localhost:4170',
        'tok',
      );
      const adapterOwned = new WeakSet<DaemonSessionClient>();
      const guard1 = createInFlightSessionGuard(teardown, adapterOwned, {
        baseUrl: 'http://localhost:4170',
        token: 'tok-1',
      });
      const guard2 = createInFlightSessionGuard(teardown, adapterOwned, {
        baseUrl: 'http://localhost:4172',
        token: 'tok-2',
      });
      const s1 = {
        sessionId: 'sess-overlap-1',
        clientId: 'client-1',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;
      const s2 = {
        sessionId: 'sess-overlap-2',
        clientId: 'client-2',
        detach: vi.fn(),
      } as unknown as DaemonSessionClient;

      guard1.set(s1);
      // Even after teardown moves to a newer endpoint, releasing guard1 must
      // detach s1 against the endpoint snapshot recorded when guard1 started.
      teardown.baseUrl = 'http://localhost:4172';
      teardown.token = 'tok-2';
      guard2.set(s2);

      // Releasing guard1 (unscoped catch or expected s1) only detaches s1; s2 remains tracked.
      expect(guard1.release()).toBe(true);
      expect(guard1.release(s1)).toBe(false);
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'http://localhost:4170/session/sess-overlap-1/detach',
      );
      expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
      // Live-page release: the page is not hidden, so no unload-surviving fetch.
      expect(fetchMock.mock.calls[0]?.[1]?.keepalive).toBe(false);
      expect(teardown.inFlightSessions.has(s2)).toBe(true);
      expect(guard2.take(s2)).toBe(true);
      expect(guard2.release()).toBe(false);
    });

    it('passes keepalive to an adapter-owned session released through detachSessionOnPageHide', () => {
      const detach = vi.fn(async () => undefined);
      const adapterSession = {
        sessionId: 'sa-control',
        clientId: 'client-sa-control',
        detach,
      } as unknown as DaemonSessionClient;
      const adapterOwned = new WeakSet<DaemonSessionClient>([adapterSession]);
      const controls = createSessionEventStreamControls({
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        sessionRef: { current: undefined },
        teardownRef: {
          current: createSessionPageHideState('http://a:4170', 'tok-a'),
        },
        adapterOwnedSessions: adapterOwned,
        restartEventStreamOnPrompt: false,
      });

      controls.detachSessionOnPageHide(adapterSession);

      expect(detach).toHaveBeenCalledWith({ keepalive: true });
    });

    it('releases the retained outgoing session on both detach outcomes', async () => {
      const teardownRef = {
        current: createSessionPageHideState('http://a:4170', 'tok-a'),
      };
      const controls = createSessionEventStreamControls({
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        sessionRef: { current: undefined },
        teardownRef,
        adapterOwnedSessions: new WeakSet(),
        restartEventStreamOnPrompt: false,
      });
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      try {
        for (const outcome of ['reject', 'resolve'] as const) {
          const outgoing = {
            sessionId: `sess-outgoing-${outcome}`,
            clientId: `client-outgoing-${outcome}`,
            detach: vi.fn(() =>
              outcome === 'reject'
                ? Promise.reject(new Error('detach failed'))
                : Promise.resolve(),
            ),
          } as unknown as DaemonSessionClient;

          const pending = detachOutgoingSession(
            outgoing,
            controls.retainSessionForPageHide,
          );
          // Reachable by the pagehide sweep while the POST is in flight.
          expect(teardownRef.current.inFlightSessions.has(outgoing)).toBe(true);
          await pending;
          // A failed switch detach must not leak the retained entry.
          expect(teardownRef.current.inFlightSessions.has(outgoing)).toBe(
            false,
          );
        }
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('retains an outgoing session at its creating endpoint even when the live endpoint already moved', async () => {
      const teardownRef = {
        current: createSessionPageHideState('http://a:4170', 'tok-a'),
      };
      const controls = createSessionEventStreamControls({
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        sessionRef: { current: undefined },
        teardownRef,
        adapterOwnedSessions: new WeakSet(),
        restartEventStreamOnPrompt: false,
      });
      const fetchMock = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const outgoing = {
        sessionId: 'sess-retained-a',
        clientId: 'client-retained-a',
        detach: vi.fn(async () => undefined),
      } as unknown as DaemonSessionClient;
      // Created at A, then the host moved to B before the switch retained it.
      controls.beginSessionCreate()(outgoing);
      teardownRef.current.baseUrl = 'http://b:4170';
      teardownRef.current.token = 'tok-b';
      controls.retainSessionForPageHide(outgoing);

      const unregister = registerSessionPageHideRelease({
        sessionRef: { current: undefined },
        teardownRef,
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        pendingSessionLoadRef: { current: undefined },
        adapterOwnedSessions: new WeakSet(),
      });
      try {
        window.dispatchEvent(new Event('pagehide'));
        await vi.waitFor(() => {
          expect(fetchMock).toHaveBeenCalledTimes(1);
        });
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(String(url)).toBe(
          'http://a:4170/session/sess-retained-a/detach',
        );
        expect(new Headers(init.headers).get('authorization')).toBe(
          'Bearer tok-a',
        );
        expect(init.keepalive).toBe(true);
      } finally {
        unregister();
      }
    });

    it('binds a created session to the endpoint captured BEFORE the create was awaited', async () => {
      const teardownRef = {
        current: createSessionPageHideState('http://a:4170', 'tok-a'),
      };
      const controls = createSessionEventStreamControls({
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        sessionRef: { current: undefined },
        teardownRef,
        adapterOwnedSessions: new WeakSet(),
        restartEventStreamOnPrompt: false,
      });
      const fetchMock = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      // Snapshot at create start, exactly as trackCreate does before its await.
      const bind = controls.beginSessionCreate();
      const created = {
        sessionId: 'sess-created-mid-move',
        clientId: 'client-created-mid-move',
        detach: vi.fn(async () => undefined),
      } as unknown as DaemonSessionClient;

      // The host moves to another daemon while the create POST is in flight.
      teardownRef.current.baseUrl = 'http://b:4170';
      teardownRef.current.token = 'tok-b';
      bind(created);

      controls.detachSessionOnPageHide(created);
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(url)).toBe(
        'http://a:4170/session/sess-created-mid-move/detach',
      );
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer tok-a');
      expect(headers.get('x-qwen-client-id')).toBe('client-created-mid-move');
      expect(init.keepalive).toBe(true);
    });

    it('passes { keepalive: true } to adapter-owned active, in-flight, and restored sessions on terminal pagehide, but omits it on live-page inFlight release', async () => {
      const adapterOwned = new WeakSet<DaemonSessionClient>();
      const activeDetach = vi.fn(async () => undefined);
      const inFlightDetach = vi.fn(async () => undefined);
      const restoredDetach = vi.fn(async () => undefined);
      const liveReleaseDetach = vi.fn(async () => undefined);

      const makeAdapterSession = (
        id: string,
        detach: ReturnType<typeof vi.fn>,
      ) => {
        const s = {
          sessionId: id,
          clientId: `client-${id}`,
          detach,
        } as unknown as DaemonSessionClient;
        adapterOwned.add(s);
        return s;
      };

      const active = makeAdapterSession('sa-active', activeDetach);
      const inFlight = makeAdapterSession('sa-inflight', inFlightDetach);
      const restored = makeAdapterSession('sa-restored', restoredDetach);
      const liveInFlight = makeAdapterSession('sa-live', liveReleaseDetach);

      const teardownRef = {
        current: createSessionPageHideState('http://localhost:4170', 'tok'),
      };
      const liveGuard = createInFlightSessionGuard(
        teardownRef.current,
        adapterOwned,
      );
      liveGuard.set(liveInFlight);
      expect(liveGuard.release(liveInFlight)).toBe(true);
      expect(liveReleaseDetach).toHaveBeenCalledOnce();
      expect(liveReleaseDetach).toHaveBeenCalledWith();

      const pageHideGuard = createInFlightSessionGuard(
        teardownRef.current,
        adapterOwned,
      );
      pageHideGuard.set(inFlight);

      const sessionRef: { current: DaemonSessionClient | undefined } = {
        current: active,
      };
      const eventStreamRef: { current: SessionEventStreamHandle | undefined } =
        { current: undefined };
      const reconnectAbortRef: { current: AbortController | undefined } = {
        current: undefined,
      };
      const pendingSessionLoadRef: {
        current: PageHidePendingLoad | undefined;
      } = {
        current: { restoredSession: restored, reject: vi.fn() },
      };

      const unregister = registerSessionPageHideRelease({
        sessionRef,
        teardownRef,
        eventStreamRef,
        reconnectAbortRef,
        pendingSessionLoadRef,
        adapterOwnedSessions: adapterOwned,
      });

      try {
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(activeDetach).toHaveBeenCalledWith({ keepalive: true });
        expect(inFlightDetach).toHaveBeenCalledWith({ keepalive: true });
        expect(restoredDetach).toHaveBeenCalledWith({ keepalive: true });
      } finally {
        unregister();
      }
    });

    it('transfers creation ownership only after the provider registers its attachment', async () => {
      const adapterOwned = new WeakSet<DaemonSessionClient>();
      const attachment = {
        sessionId: 'created-provider-pending',
        clientId: 'created-provider-client',
        detach: vi.fn(async () => undefined),
      } as unknown as DaemonSessionClient;
      adapterOwned.add(attachment);
      const creatorState = createSessionPageHideState(
        'http://provider.invalid',
        'creator-token',
      );
      const providerState = createSessionPageHideState(
        'http://provider.invalid',
        'provider-token',
      );
      const creatorGuard = createInFlightSessionGuard(
        creatorState,
        adapterOwned,
      );
      const providerGuard = createInFlightSessionGuard(
        providerState,
        adapterOwned,
      );
      const handoff = vi.fn(() => creatorGuard.take(attachment));
      const forgetHandoff = registerCreatedPanePageHideHandoff({
        sessionId: attachment.sessionId,
        clientId: attachment.clientId,
        baseUrl: 'http://provider.invalid',
        handoff,
      });
      creatorGuard.set(attachment);
      const releaseCreator = registerSessionPageHideRelease({
        sessionRef: { current: undefined },
        teardownRef: { current: creatorState },
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        pendingSessionLoadRef: { current: undefined },
        adapterOwnedSessions: adapterOwned,
      });
      const releaseProvider = registerSessionPageHideRelease({
        sessionRef: { current: undefined },
        teardownRef: { current: providerState },
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        pendingSessionLoadRef: { current: undefined },
        adapterOwnedSessions: adapterOwned,
      });
      try {
        expect(
          claimCreatedPanePageHideHandoff({
            sessionId: 'another-session',
            clientId: attachment.clientId,
            baseUrl: 'http://provider.invalid',
          }),
        ).toBe(false);
        expect(creatorState.inFlightSessions.has(attachment)).toBe(true);

        expect(handoff).not.toHaveBeenCalled();
        providerGuard.attach(attachment);
        expect(handoff).toHaveBeenCalledOnce();
        expect(creatorState.inFlightSessions.has(attachment)).toBe(false);
        expect(providerState.inFlightSessions.has(attachment)).toBe(true);

        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(attachment.detach).toHaveBeenCalledExactlyOnceWith({
          keepalive: true,
        });
        expect(
          claimCreatedPanePageHideHandoff({
            sessionId: attachment.sessionId,
            clientId: attachment.clientId,
          }),
        ).toBe(false);
      } finally {
        forgetHandoff();
        releaseCreator();
        releaseProvider();
      }
    });

    it('keeps same-name handoffs isolated per daemon endpoint', () => {
      const create = () =>
        vi.fn(() => {
          handoffCalls.push(created);
          return true;
        });
      const handoffCalls: string[] = [];
      let created = 'a';
      const handoffA = create();
      created = 'b';
      const handoffB = create();
      const identity = {
        sessionId: 'same-session',
        clientId: 'same-client',
      };
      const forgetA = registerCreatedPanePageHideHandoff({
        ...identity,
        baseUrl: 'https://daemon-a.invalid',
        handoff: handoffA,
      });
      const forgetB = registerCreatedPanePageHideHandoff({
        ...identity,
        baseUrl: 'https://daemon-b.invalid',
        handoff: handoffB,
      });
      try {
        expect(
          claimCreatedPanePageHideHandoff({
            ...identity,
            baseUrl: 'https://daemon-c.invalid',
          }),
        ).toBe(false);
        expect(handoffA).not.toHaveBeenCalled();
        expect(
          claimCreatedPanePageHideHandoff({
            ...identity,
            baseUrl: 'https://daemon-b.invalid',
          }),
        ).toBe(true);
        expect(handoffA).not.toHaveBeenCalled();
        expect(handoffB).toHaveBeenCalledOnce();
        expect(
          claimCreatedPanePageHideHandoff({
            ...identity,
            baseUrl: 'https://daemon-a.invalid',
          }),
        ).toBe(true);
        expect(handoffA).toHaveBeenCalledOnce();
      } finally {
        forgetA();
        forgetB();
      }
    });
  });
});
