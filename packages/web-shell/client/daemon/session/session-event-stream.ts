/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import { delay, getReconnectDelayMs } from '../timing.js';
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
