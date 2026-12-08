/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import { findDaemonAvailability } from '../availability.js';
import { delay, getReconnectDelayMs } from '../timing.js';
import { detachDaemonClient } from './clientLifecycle.js';
import {
  resetSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import type { DaemonConnectionState } from './types.js';

export interface SessionEventStreamHandle {
  sessionId: string;
  controller: AbortController;
  restartRequested: boolean;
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
  const onEffectAbort = () => reconnectAbort.abort();
  effectSignal.addEventListener('abort', onEffectAbort, { once: true });
  try {
    await delay(delayMs, reconnectAbort.signal);
  } finally {
    effectSignal.removeEventListener('abort', onEffectAbort);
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

export function createSessionEventStreamControls(opts: {
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  sessionRef: { current: DaemonSessionClient | undefined };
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
  };
}

export function detachDaemonSessionBestEffort(opts: {
  session: DaemonSessionClient;
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  baseUrl: string | undefined;
  token: string | undefined;
  warnOnFailure?: boolean;
}): void {
  const { session, adapterOwnedSessions, baseUrl, token, warnOnFailure } = opts;
  if (adapterOwnedSessions.has(session)) {
    void session.detach().catch((err) => {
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
  }).catch((err) => {
    if (!warnOnFailure) return;
    const state = findDaemonAvailability(baseUrl, token)?.getSnapshot();
    if (state === undefined || state === 'available') {
      console.warn('[DaemonSessionProvider] detach failed:', err);
    }
  });
}

export function registerSessionPageHideRelease(opts: {
  sessionRef: { current: DaemonSessionClient | undefined };
  eventStreamRef: { current: SessionEventStreamHandle | undefined };
  reconnectAbortRef: { current: AbortController | undefined };
  effectAbortRef: { current: AbortController | undefined };
  pendingSessionLoadRef: {
    current: { restoredSession?: DaemonSessionClient } | undefined;
  };
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  baseUrl: string | undefined;
  token: string | undefined;
}): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    abortSessionEventStream({
      eventStreamRef: opts.eventStreamRef,
      reconnectAbortRef: opts.reconnectAbortRef,
    });
    const pending = opts.pendingSessionLoadRef.current;
    const restored = pending?.restoredSession;
    if (pending && restored) {
      pending.restoredSession = undefined;
      detachDaemonSessionBestEffort({
        session: restored,
        adapterOwnedSessions: opts.adapterOwnedSessions,
        baseUrl: opts.baseUrl,
        token: opts.token,
      });
    }
    const session = opts.sessionRef.current;
    opts.sessionRef.current = undefined;
    opts.effectAbortRef.current?.abort();
    if (session) {
      detachDaemonSessionBestEffort({
        session,
        adapterOwnedSessions: opts.adapterOwnedSessions,
        baseUrl: opts.baseUrl,
        token: opts.token,
      });
    }
  };
  window.addEventListener('pagehide', onPageHide);
  return () => window.removeEventListener('pagehide', onPageHide);
}
