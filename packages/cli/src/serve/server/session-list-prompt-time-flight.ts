/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';

export type PromptTimeDirtyReason = 'all' | 'transcript' | 'sidecar';

export interface PromptTimeFlightOutcome {
  value: string | undefined;
  stale: boolean;
}

interface PromptTimeFlightEntry {
  readonly key: string;
  readonly baseScopePrefix: string;
  readonly lowerSessionId: string;
  readonly allowSidecarWrite: boolean;
  readonly controller: AbortController;
  waiterCount: number;
  stale: boolean;
  promise: Promise<string | undefined>;
}

const activeFlights = new Map<string, PromptTimeFlightEntry>();
const cacheGenerationIds = new WeakMap<object, number>();
let nextCacheGenerationId = 1;

function getCacheGenerationId(cacheToken: object | undefined): number {
  if (cacheToken === undefined) return 0;
  let id = cacheGenerationIds.get(cacheToken);
  if (id === undefined) {
    id = nextCacheGenerationId++;
    cacheGenerationIds.set(cacheToken, id);
  }
  return id;
}

export function buildPromptTimeFlightScope(
  runtimeBaseDir: string,
  workspaceCwd: string,
  archiveState: SessionArchiveState,
): string {
  return `${runtimeBaseDir}\0${workspaceCwd}\0${archiveState}`;
}

export function buildPromptTimeFlightKey(
  scopeKey: string,
  sessionId: string,
  allowSidecarWrite: boolean,
  preferCache: boolean,
  cacheToken?: object,
): string {
  return `${scopeKey}\0${getCacheGenerationId(cacheToken)}\0${sessionId.toLowerCase()}\0${allowSidecarWrite ? 'w' : 'r'}\0${preferCache ? 'c' : 'f'}`;
}

export function hasActivePromptTimeFlight(
  scopeKey: string,
  sessionId: string,
  allowSidecarWrite: boolean,
  preferCache: boolean,
  cacheToken?: object,
): boolean {
  return activeFlights.has(
    buildPromptTimeFlightKey(
      scopeKey,
      sessionId,
      allowSidecarWrite,
      preferCache,
      cacheToken,
    ),
  );
}

/**
 * Marks matching in-flight prompt-time reads stale and detaches them so
 * subsequent callers start fresh reads and stale outcomes are never committed
 * back into the snapshot cache.
 *
 * When `reason === 'sidecar'` (a `.prompt-time.json` watcher event), writable
 * flights (`allowSidecarWrite: true`) are exempt because their own self-heal
 * sidecar write emits that watcher event before `getLastUserPromptAt` returns.
 */
export function invalidatePromptTimeFlights(
  scopeKey?: string,
  sessionId?: string | null,
  reason: PromptTimeDirtyReason = 'all',
): void {
  if (scopeKey === undefined) {
    for (const entry of activeFlights.values()) {
      entry.stale = true;
    }
    activeFlights.clear();
    return;
  }
  const lowerId =
    typeof sessionId === 'string' ? sessionId.toLowerCase() : null;
  for (const [key, entry] of activeFlights) {
    if (entry.baseScopePrefix !== scopeKey) continue;
    if (lowerId !== null && entry.lowerSessionId !== lowerId) continue;
    if (reason === 'sidecar' && entry.allowSidecarWrite) continue;
    entry.stale = true;
    activeFlights.delete(key);
  }
}

export function runPromptTimeSingleFlight(
  scopeKey: string,
  sessionId: string,
  allowSidecarWrite: boolean,
  preferCache: boolean,
  signal: AbortSignal | undefined,
  runner: (flightSignal: AbortSignal) => Promise<string | undefined>,
  cacheToken?: object,
): Promise<PromptTimeFlightOutcome> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  const key = buildPromptTimeFlightKey(
    scopeKey,
    sessionId,
    allowSidecarWrite,
    preferCache,
    cacheToken,
  );
  let entry = activeFlights.get(key);
  if (entry !== undefined) {
    entry.waiterCount += 1;
  } else {
    const controller = new AbortController();
    const created: PromptTimeFlightEntry = {
      key,
      baseScopePrefix: scopeKey,
      lowerSessionId: sessionId.toLowerCase(),
      allowSidecarWrite,
      controller,
      waiterCount: 1,
      stale: false,
      promise: Promise.resolve(undefined),
    };
    activeFlights.set(key, created);
    let runPromise: Promise<string | undefined>;
    try {
      runPromise = runner(controller.signal);
    } catch (error) {
      runPromise = Promise.reject(error);
    }
    created.promise = runPromise.finally(() => {
      if (activeFlights.get(key) === created) {
        activeFlights.delete(key);
      }
    });
    // Suppress unhandled rejection when all waiters abort before settlement.
    created.promise.catch(() => undefined);
    entry = created;
  }

  const target = entry;
  return new Promise<PromptTimeFlightOutcome>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      target.waiterCount -= 1;
      if (target.waiterCount <= 0) {
        if (activeFlights.get(target.key) === target) {
          activeFlights.delete(target.key);
        }
        target.controller.abort(signal?.reason);
      }
      reject(signal?.reason);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }
    void target.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        target.waiterCount -= 1;
        resolve({ value, stale: target.stale });
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        target.waiterCount -= 1;
        reject(error);
      },
    );
  });
}
