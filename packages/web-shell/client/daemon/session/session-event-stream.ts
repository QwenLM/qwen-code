/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  DaemonSessionClient,
  DaemonSseConnectReason,
} from '@qwen-code/sdk/daemon';
import { findDaemonAvailability } from '../availability.js';
import { delay, getReconnectDelayMs } from '../timing.js';
import { detachDaemonClient } from './clientLifecycle.js';
import {
  resetSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import type { DaemonConnectionState } from './types.js';

/**
 * Maximum silent age on an open SSE stream when returning to the foreground
 * before smoothly rebuilding the stream with `Last-Event-ID`. Exceeds the
 * daemon's 15s `: heartbeat` cadence with margin for jitter so healthy streams
 * stay untouched while mobile-suspended half-open sockets recover immediately.
 */
export const DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS = 20_000;

export interface SessionEventStreamHandle {
  sessionId: string;
  controller: AbortController;
  restartRequested: boolean;
  restartConnectReason?: DaemonSseConnectReason;
  restartMinStreamActivityAt?: number;
  suspended?: boolean;
  /**
   * Epoch ms of the most recent stream open/ready or wire activity (including
   * `: heartbeat` comments).
   */
  lastActivityAt?: number;
}

export function isSessionEventStreamLive(
  eventStream: SessionEventStreamHandle | undefined,
  sessionId: string,
): boolean {
  return eventStream?.sessionId === sessionId;
}

export function restartSessionEventStream(opts: {
  sessionId: string;
  eventStream: SessionEventStreamHandle | undefined;
  restartEventStreamOnPrompt: boolean;
  currentSessionId: string | undefined;
  reconnectAbort: AbortController | undefined;
}): void {
  const {
    sessionId,
    eventStream,
    restartEventStreamOnPrompt,
    currentSessionId,
    reconnectAbort,
  } = opts;
  if (eventStream?.sessionId === sessionId) {
    if (!restartEventStreamOnPrompt) return;
    eventStream.restartRequested = true;
    eventStream.controller.abort();
    return;
  }
  if (currentSessionId === sessionId) {
    reconnectAbort?.abort();
  }
}

export async function waitForSessionEventStreamReconnect(
  attempt: number,
  config: { reconnectDelayMs: number; maxReconnectDelayMs: number },
  effectSignal: AbortSignal,
  reconnectAbortRef: { current: AbortController | undefined },
): Promise<void> {
  const delayMs = getReconnectDelayMs(
    attempt,
    config.reconnectDelayMs,
    config.maxReconnectDelayMs,
  );
  reconnectAbortRef.current?.abort();
  const reconnectAbort = new AbortController();
  reconnectAbortRef.current = reconnectAbort;
  const wake = () => reconnectAbort.abort();
  const onVisibilityChange = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      wake();
    }
  };
  const onPageShow = () => {
    if (
      typeof document === 'undefined' ||
      document.visibilityState !== 'hidden'
    ) {
      wake();
    }
  };
  effectSignal.addEventListener('abort', wake, { once: true });
  const hasWindow =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function';
  const hasDocument =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function';
  if (hasWindow) {
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', onPageShow);
  }
  if (hasDocument) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  try {
    await delay(delayMs, reconnectAbort.signal);
  } finally {
    effectSignal.removeEventListener('abort', wake);
    if (hasWindow) {
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', onPageShow);
    }
    if (hasDocument) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (reconnectAbortRef.current === reconnectAbort) {
      reconnectAbortRef.current = undefined;
    }
  }
}

export function clearSessionEventStream(opts: {
  eventStream: SessionEventStreamHandle | undefined;
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  configStreamOwner: DaemonSessionClient | undefined;
  sessionRef: { current: DaemonSessionClient | undefined };
  sessionConfigGeneration: SessionConfigSyncMap;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
}): void {
  const {
    eventStream,
    eventStreamRef,
    configStreamOwner,
    sessionRef,
    sessionConfigGeneration,
    setConnection,
  } = opts;
  if (!eventStream || eventStreamRef.current !== eventStream) return;
  if (configStreamOwner && sessionRef.current === configStreamOwner) {
    resetSessionConfigSync(sessionConfigGeneration, configStreamOwner);
    setConnection((current) =>
      sessionRef.current === configStreamOwner
        ? {
            ...current,
            workflowModeStatus: 'syncing',
            workflowModePending: false,
          }
        : current,
    );
  }
  eventStreamRef.current = undefined;
}

export function abortSessionEventStream(opts: {
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef?: { current: AbortController | undefined };
  sessionId?: string;
}): boolean {
  const { eventStreamRef, reconnectAbortRef, sessionId } = opts;
  const current = eventStreamRef.current;
  let aborted = false;
  if (current && (sessionId === undefined || current.sessionId === sessionId)) {
    current.restartRequested = false;
    eventStreamRef.current = undefined;
    current.controller.abort();
    aborted = true;
  }
  if (sessionId === undefined && reconnectAbortRef?.current) {
    const reconnectAbort = reconnectAbortRef.current;
    reconnectAbortRef.current = undefined;
    reconnectAbort.abort();
    aborted = true;
  }
  return aborted;
}

export interface SessionEndpoint {
  baseUrl: string | undefined;
  token: string | undefined;
  fetch?: typeof globalThis.fetch;
}

export interface SessionPageHideState {
  effectAbort: AbortController | undefined;
  inFlightSessions: Map<DaemonSessionClient, SessionEndpoint>;
  // A session outlives the endpoint props (kept across a same-session reload,
  // or created while the host moves to another daemon), so releasing it must
  // not follow the live endpoint.
  sessionEndpoints: WeakMap<DetachableDaemonSession, SessionEndpoint>;
  pageHidden: boolean;
  baseUrl: string | undefined;
  token: string | undefined;
  fetch: typeof globalThis.fetch | undefined;
}

export function createSessionPageHideState(
  baseUrl: string | undefined,
  token: string | undefined,
  fetch?: typeof globalThis.fetch,
): SessionPageHideState {
  return {
    effectAbort: undefined,
    inFlightSessions: new Map(),
    sessionEndpoints: new WeakMap(),
    pageHidden: false,
    baseUrl,
    token,
    fetch,
  };
}

/** First writer wins: the creating endpoint, never a later re-render's. */
function rememberSessionEndpoint(
  state: SessionPageHideState,
  session: DetachableDaemonSession,
  endpoint: SessionEndpoint,
): void {
  if (!state.sessionEndpoints.has(session)) {
    state.sessionEndpoints.set(session, endpoint);
  }
}

function resolveSessionEndpoint(
  state: SessionPageHideState,
  session: DetachableDaemonSession,
): SessionEndpoint {
  return (
    state.sessionEndpoints.get(session) ?? {
      baseUrl: state.baseUrl,
      token: state.token,
      fetch: state.fetch,
    }
  );
}

export type DetachableDaemonSession =
  | DaemonSessionClient
  | { sessionId: string; clientId?: string };

export function rejectIfPageHidden(
  isPageHidden: () => boolean,
  detachSessionOnPageHide: (session: DetachableDaemonSession) => void,
  session?: DetachableDaemonSession,
  message = 'Session creation interrupted by pagehide',
): DOMException | undefined {
  if (!isPageHidden()) return undefined;
  if (session) detachSessionOnPageHide(session);
  return new DOMException(message, 'AbortError');
}

export function createSessionEventStreamControls(opts: {
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  sessionRef: { current: DaemonSessionClient | undefined };
  teardownRef: { current: SessionPageHideState };
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  restartEventStreamOnPrompt: boolean;
}) {
  return {
    abortEventStream: (sessionId?: string) =>
      abortSessionEventStream({
        eventStreamRef: opts.eventStreamRef,
        reconnectAbortRef: opts.reconnectAbortRef,
        sessionId,
      }),
    restartEventStream: (sessionId: string) =>
      restartSessionEventStream({
        sessionId,
        eventStream: opts.eventStreamRef.current,
        restartEventStreamOnPrompt: opts.restartEventStreamOnPrompt,
        currentSessionId: opts.sessionRef.current?.sessionId,
        reconnectAbort: opts.reconnectAbortRef.current,
      }),
    isEventStreamLive: (sessionId: string) =>
      isSessionEventStreamLive(opts.eventStreamRef.current, sessionId),
    isPageHidden: () => opts.teardownRef.current.pageHidden,
    detachSessionOnPageHide: (session: DetachableDaemonSession) => {
      const state = opts.teardownRef.current;
      detachDaemonSessionBestEffort({
        session,
        adapterOwnedSessions: opts.adapterOwnedSessions,
        ...resolveSessionEndpoint(state, session),
        keepalive: true,
      });
    },
    // Snapshot the endpoint BEFORE the create is awaited: the host can move to
    // another daemon while the create POST is in flight, and the session minted
    // by that POST belongs to the endpoint that issued it.
    beginSessionCreate: () => {
      const state = opts.teardownRef.current;
      const endpoint = {
        baseUrl: state.baseUrl,
        token: state.token,
        fetch: state.fetch,
      };
      return (session: DetachableDaemonSession) => {
        rememberSessionEndpoint(state, session, endpoint);
      };
    },
    // Keeps an outgoing session reachable by the pagehide sweep while its
    // live-page detach POST is still in flight; the caller releases on settle.
    retainSessionForPageHide: (session: DaemonSessionClient) => {
      const state = opts.teardownRef.current;
      const endpoint = resolveSessionEndpoint(state, session);
      state.inFlightSessions.set(session, endpoint);
      return () => {
        if (state.inFlightSessions.get(session) === endpoint) {
          state.inFlightSessions.delete(session);
        }
      };
    },
  };
}

export function detachDaemonSessionBestEffort(opts: {
  session: DetachableDaemonSession;
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  baseUrl: string | undefined;
  token: string | undefined;
  fetch?: typeof globalThis.fetch;
  warnOnFailure?: boolean;
  keepalive?: boolean;
}): void {
  const {
    session,
    adapterOwnedSessions,
    baseUrl,
    token,
    fetch,
    warnOnFailure,
    keepalive,
  } = opts;
  if (
    'detach' in session &&
    typeof session.detach === 'function' &&
    adapterOwnedSessions.has(session)
  ) {
    const detachPromise = keepalive
      ? session.detach({ keepalive: true })
      : session.detach();
    void detachPromise.catch((err) => {
      if (warnOnFailure) {
        console.warn('[DaemonSessionProvider] detach failed:', err);
      }
    });
    return;
  }
  if (!baseUrl || !session.clientId) return;
  void detachDaemonClient({
    baseUrl,
    token,
    sessionId: session.sessionId,
    clientId: session.clientId,
    keepalive,
    fetch,
  }).catch((err) => {
    if (!warnOnFailure) return;
    const state = findDaemonAvailability(baseUrl, token)?.getSnapshot();
    if (state === undefined || state === 'available') {
      console.warn('[DaemonSessionProvider] detach failed:', err);
    }
  });
}

/**
 * The outgoing session has already left sessionRef and the in-flight registry,
 * so keep it reachable by the pagehide sweep until its detach POST settles.
 */
export function detachOutgoingSession(
  session: DaemonSessionClient,
  retainSessionForPageHide: (session: DaemonSessionClient) => () => void,
): Promise<void> {
  const releaseRetained = retainSessionForPageHide(session);
  return session
    .detach()
    .catch((error: unknown) => {
      console.warn(
        '[DaemonSessionActions] detach before session switch failed:',
        error,
      );
    })
    .finally(releaseRetained);
}

export function createInFlightSessionGuard(
  teardown: SessionPageHideState,
  adapterOwnedSessions: WeakSet<DaemonSessionClient>,
  endpoint: SessionEndpoint = {
    baseUrl: teardown.baseUrl,
    token: teardown.token,
    fetch: teardown.fetch,
  },
) {
  let owned: DaemonSessionClient | undefined;
  return {
    set(session: DaemonSessionClient) {
      owned = session;
      teardown.inFlightSessions.set(session, endpoint);
      rememberSessionEndpoint(teardown, session, endpoint);
    },
    take(expectedSession: DaemonSessionClient): boolean {
      if (owned === expectedSession) owned = undefined;
      return teardown.inFlightSessions.delete(expectedSession);
    },
    release(expectedSession?: DaemonSessionClient): boolean {
      const target = expectedSession ?? owned;
      if (!target) return false;
      if (owned === target) owned = undefined;
      const recordedEndpoint = teardown.inFlightSessions.get(target);
      if (!teardown.inFlightSessions.delete(target)) return false;
      detachDaemonSessionBestEffort({
        session: target,
        adapterOwnedSessions,
        baseUrl: (recordedEndpoint ?? endpoint).baseUrl,
        token: (recordedEndpoint ?? endpoint).token,
        fetch: (recordedEndpoint ?? endpoint).fetch,
        warnOnFailure: true,
        keepalive: teardown.pageHidden,
      });
      return true;
    },
  };
}

export interface PageHidePendingLoad {
  timeout?: ReturnType<typeof setTimeout>;
  reject: (error: unknown) => void;
  restoredSession?: DaemonSessionClient;
}

function rejectPendingLoadOnPageHide(opts: {
  pendingSessionLoadRef: { current: PageHidePendingLoad | undefined };
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  state: SessionPageHideState;
}): void {
  const pending = opts.pendingSessionLoadRef.current;
  if (!pending) return;
  opts.pendingSessionLoadRef.current = undefined;
  if (pending.timeout !== undefined) clearTimeout(pending.timeout);
  const restored = pending.restoredSession;
  if (restored) {
    pending.restoredSession = undefined;
    detachDaemonSessionBestEffort({
      session: restored,
      adapterOwnedSessions: opts.adapterOwnedSessions,
      ...resolveSessionEndpoint(opts.state, restored),
      keepalive: true,
    });
  }
  pending.reject(
    new DOMException('Session load interrupted by pagehide', 'AbortError'),
  );
}

export function registerSessionPageHideRelease(opts: {
  sessionRef: { current: DaemonSessionClient | undefined };
  teardownRef: { current: SessionPageHideState };
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  pendingSessionLoadRef: { current: PageHidePendingLoad | undefined };
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
}): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    const state = opts.teardownRef.current;
    state.pageHidden = true;
    abortSessionEventStream({
      eventStreamRef: opts.eventStreamRef,
      reconnectAbortRef: opts.reconnectAbortRef,
    });
    rejectPendingLoadOnPageHide({
      pendingSessionLoadRef: opts.pendingSessionLoadRef,
      adapterOwnedSessions: opts.adapterOwnedSessions,
      state,
    });
    const session = opts.sessionRef.current;
    opts.sessionRef.current = undefined;
    const inFlight = [...state.inFlightSessions.entries()];
    state.inFlightSessions.clear();
    state.effectAbort?.abort();
    for (const [pendingSession, endpoint] of inFlight) {
      if (pendingSession === session) continue;
      detachDaemonSessionBestEffort({
        session: pendingSession,
        adapterOwnedSessions: opts.adapterOwnedSessions,
        baseUrl: endpoint.baseUrl,
        token: endpoint.token,
        fetch: endpoint.fetch,
        keepalive: true,
      });
    }
    if (session) {
      detachDaemonSessionBestEffort({
        session,
        adapterOwnedSessions: opts.adapterOwnedSessions,
        ...resolveSessionEndpoint(state, session),
        keepalive: true,
      });
    }
  };
  window.addEventListener('pagehide', onPageHide);
  return () => window.removeEventListener('pagehide', onPageHide);
}

export function useSessionPageHideRelease(opts: {
  sessionRef: { current: DaemonSessionClient | undefined };
  teardownRef: { current: SessionPageHideState };
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  pendingSessionLoadRef: { current: PageHidePendingLoad | undefined };
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  endpoint: SessionEndpoint;
}): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  // Publish in the commit phase: an interrupted render must not leave an
  // uncommitted daemon in the state the pagehide sweep releases to.
  useEffect(() => {
    opts.teardownRef.current.baseUrl = opts.endpoint.baseUrl;
    opts.teardownRef.current.token = opts.endpoint.token;
    opts.teardownRef.current.fetch = opts.endpoint.fetch;
  }, [
    opts.teardownRef,
    opts.endpoint.baseUrl,
    opts.endpoint.token,
    opts.endpoint.fetch,
  ]);
  useEffect(() => registerSessionPageHideRelease(optsRef.current), []);
}

/**
 * Owns the create-lifecycle flags so a create that outlives its caller can
 * still be retired, and binds each created session to the endpoint that was
 * current when the create started.
 */
export function createCreateTracker(
  beginSessionCreate: () => (session: DetachableDaemonSession) => void,
) {
  let started = false;
  let settled = false;
  let retireLate = false;
  return {
    trackCreate<T extends DetachableDaemonSession>(
      request: Promise<T>,
      retire: (created: T) => Promise<unknown>,
    ): Promise<T> {
      started = true;
      const bindCreatingEndpoint = beginSessionCreate();
      void request.then(
        (created) => {
          settled = true;
          bindCreatingEndpoint(created);
          if (retireLate) {
            void retire(created).catch((error: unknown) => {
              console.warn(
                '[DaemonSessionActions] detach after timed-out create failed:',
                error,
              );
            });
          }
        },
        () => {
          settled = true;
        },
      );
      return request;
    },
    armLateRetire(): void {
      if (started && !settled) retireLate = true;
    },
  };
}

/**
 * Whether a reconnect runner has been superseded by someone else taking over
 * the session reference. Keyed on the runner's own session rather than the
 * shared ref alone: a resync clears both before reconnecting, so it must not
 * read as a switch, while a switch or clear leaves the runner holding a session
 * the ref no longer points at.
 *
 * Used after the backoff wait to skip the next iteration's metadata reads and
 * pre-guard bookkeeping for an abandoned session. It is not what prevents a
 * second SSE subscription: the load-bearing check is the older
 * `sessionRef.current !== activeSession` guard that returns from the runner
 * once those reads settle, ahead of the loop's only `activeSession.events(`
 * call.
 */
export function isReconnectSuperseded(
  runnerSession: DaemonSessionClient | undefined,
  currentSession: DaemonSessionClient | undefined,
): boolean {
  return runnerSession !== undefined && currentSession !== runnerSession;
}

export interface SessionForegroundRecoveryOptions {
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  teardownRef?: { current: SessionPageHideState };
  staleThresholdMs?: number;
  now?: () => number;
}

/**
 * Fast recovery on foreground return (`visibilitychange` -> `visible`,
 * `pageshow`) and network regain (`online`):
 * - Immediately cancels any in-progress reconnect backoff sleep.
 * - Smoothly rebuilds a live SSE stream via `Last-Event-ID` when no bytes
 *   (including `: heartbeat`) arrived within `staleThresholdMs` (default 20s)
 *   or when the browser transitioned through `offline` -> `online`.
 */
export function registerSessionForegroundRecovery(
  opts: SessionForegroundRecoveryOptions,
): () => void {
  const hasWindow =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function';
  const hasDocument =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function';
  if (!hasWindow && !hasDocument) return () => undefined;

  const staleThresholdMs =
    opts.staleThresholdMs ?? DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS;
  const now = opts.now ?? Date.now;
  // Driven solely by real browser `offline` events so loopback-only netns
  // (where `navigator.onLine === false`) does not falsely mark healthy streams
  // as having gone offline.
  let sawOffline = false;

  const handleResume = (source: 'foreground' | 'online') => {
    if (opts.teardownRef?.current.pageHidden) return;
    if (
      source === 'foreground' &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    const reconnectAbort = opts.reconnectAbortRef.current;
    if (reconnectAbort && !reconnectAbort.signal.aborted) {
      reconnectAbort.abort();
    }
    const stream = opts.eventStreamRef.current;
    const recoveredFromOffline = source === 'online' && sawOffline;
    if (source === 'online') {
      sawOffline = false;
    }
    if (!stream || stream.suspended || stream.controller.signal.aborted) {
      return;
    }
    const nowMs = now();
    const lastActivityAt = stream.lastActivityAt ?? 0;
    const stale = nowMs - lastActivityAt > staleThresholdMs;
    if (stale || recoveredFromOffline) {
      stream.restartRequested = true;
      stream.restartConnectReason = 'resume';
      stream.restartMinStreamActivityAt = recoveredFromOffline
        ? nowMs
        : Math.min(nowMs, lastActivityAt + 1);
      stream.controller.abort();
    }
  };

  const onOffline = () => {
    sawOffline = true;
  };
  const onOnline = () => handleResume('online');
  const onVisibilityChange = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      handleResume('foreground');
    }
  };
  const onPageShow = () => handleResume('foreground');

  if (hasWindow) {
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow);
  }
  if (hasDocument) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return () => {
    if (hasWindow) {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageShow);
    }
    if (hasDocument) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

/**
 * Owns the whole page-hide teardown wiring for a session provider: the state
 * ref, its commit-phase endpoint publish, and the release listener.
 */
export function useSessionPageHideTeardown(
  opts: Omit<Parameters<typeof useSessionPageHideRelease>[0], 'teardownRef'>,
): { current: SessionPageHideState } {
  const teardownRef = useRef<SessionPageHideState>(
    createSessionPageHideState(
      opts.endpoint.baseUrl,
      opts.endpoint.token,
      opts.endpoint.fetch,
    ),
  );
  useSessionPageHideRelease({ ...opts, teardownRef });
  useEffect(
    () =>
      registerSessionForegroundRecovery({
        eventStreamRef: opts.eventStreamRef,
        reconnectAbortRef: opts.reconnectAbortRef,
        teardownRef,
      }),
    [opts.eventStreamRef, opts.reconnectAbortRef],
  );
  return teardownRef;
}

export interface SessionEventStreamSuspension {
  isSuspended(): boolean;
  setContextSuspended(suspended: boolean): void;
  waitWhileSuspended(signal: AbortSignal): Promise<void>;
}

const DaemonSessionEventStreamSuspensionContext = createContext<
  ((suspended: boolean) => void) | undefined
>(undefined);

export const DaemonSessionEventStreamSuspensionProvider =
  DaemonSessionEventStreamSuspensionContext.Provider;

/**
 * Ask the enclosing `DaemonSessionProvider` to pause its SSE stream while
 * preserving the attached session handle, transcript store, and `Last-Event-ID`
 * cursor. Safe no-op when rendered outside a `DaemonSessionProvider`.
 */
export function useSuspendDaemonSessionEventStream(suspended: boolean): void {
  const setSuspended = useContext(DaemonSessionEventStreamSuspensionContext);
  useEffect(() => {
    setSuspended?.(suspended);
  }, [setSuspended, suspended]);
  useEffect(
    () => () => {
      setSuspended?.(false);
    },
    [setSuspended],
  );
}

export function createSessionEventStreamSuspension(eventStreamRef: {
  current: SessionEventStreamHandle | undefined;
}): SessionEventStreamSuspension {
  let contextSuspended = false;
  const waiters = new Set<() => void>();

  return {
    isSuspended() {
      return contextSuspended;
    },
    setContextSuspended(next: boolean) {
      if (next === contextSuspended) return;
      contextSuspended = next;
      if (next) {
        const active = eventStreamRef.current;
        if (active) {
          active.suspended = true;
          active.controller.abort();
        }
        return;
      }
      for (const wake of waiters) {
        wake();
      }
      waiters.clear();
    },
    waitWhileSuspended(signal: AbortSignal): Promise<void> {
      if (!contextSuspended || signal.aborted) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const done = () => {
          waiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        waiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    },
  };
}

export function useSessionEventStreamSuspension(
  eventStreamRef: { current: SessionEventStreamHandle | undefined },
  suspensionRef: { current: SessionEventStreamSuspension | undefined },
): (suspended: boolean) => void {
  if (!suspensionRef.current) {
    suspensionRef.current = createSessionEventStreamSuspension(eventStreamRef);
  }
  return useCallback(
    (next: boolean) => {
      suspensionRef.current?.setContextSuspended(next);
    },
    [suspensionRef],
  );
}

export function bindSessionEventStream(
  sessionId: string,
  parentSignal: AbortSignal,
  eventStreamRef: { current: SessionEventStreamHandle | undefined },
): {
  eventStream: SessionEventStreamHandle;
  removeProviderAbortListener: () => void;
} {
  const controller = new AbortController();
  const eventStream: SessionEventStreamHandle = {
    sessionId,
    controller,
    restartRequested: false,
    lastActivityAt: Date.now(),
  };
  eventStreamRef.current = eventStream;
  const abortEventStream = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', abortEventStream, { once: true });
  return {
    eventStream,
    removeProviderAbortListener: () =>
      parentSignal.removeEventListener('abort', abortEventStream),
  };
}
