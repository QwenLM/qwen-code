/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const MAX_TRACKED_ENTRIES = 256;
const RECORDED_TTL_MS = 60_000;

interface RecordedEntry {
  readonly dispatchedAtMs: number;
  readonly expiresAtMs: number;
}

interface PendingWaiter {
  readonly resolve: (dispatchedAtMs: number | undefined) => void;
  readonly cleanup: () => void;
}

export function matchesNewSessionActiveModel(
  currentModelId: string | undefined,
  modelsResp:
    | { currentModelId?: unknown; availableModels?: unknown }
    | null
    | undefined,
  requestedModelId: string,
): boolean {
  if (!currentModelId || !requestedModelId) return false;
  if (currentModelId === requestedModelId) return true;
  const avail = modelsResp?.availableModels;
  if (!Array.isArray(avail)) return false;
  let baseMatchCount = 0;
  let currentMatchesBase = false;
  for (const item of avail) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      modelId?: unknown;
      _meta?: Record<string, unknown> | null;
    };
    if (rec._meta?.['baseModelId'] !== requestedModelId) continue;
    baseMatchCount += 1;
    if (rec.modelId === currentModelId) currentMatchesBase = true;
  }
  return currentMatchesBase && baseMatchCount === 1;
}

export const canSkipSuppressedSpawnRpc = {
  model: (
    suppress: boolean,
    entry: { currentModelId?: string },
    resp: {
      models?: { currentModelId?: unknown; availableModels?: unknown } | null;
    },
    requested: string,
  ): boolean =>
    suppress &&
    matchesNewSessionActiveModel(entry.currentModelId, resp.models, requested),
  approval: (
    suppress: boolean,
    planMode: boolean | undefined,
    entry: { currentApprovalMode?: string },
    requested: string,
  ): boolean =>
    suppress && !planMode && entry.currentApprovalMode === requested,
};

export function handleLlmRequestDispatchedNotification(
  params: Record<string, unknown>,
  onDispatch?: (
    sessionId: string,
    promptId: string,
    dispatchedAtMs: number,
  ) => void,
): void {
  const sessionId = params['sessionId'];
  const promptId = params['promptId'];
  const dispatchedAtMs = params['dispatchedAtMs'];
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    typeof promptId !== 'string' ||
    promptId.length === 0 ||
    typeof dispatchedAtMs !== 'number' ||
    !Number.isSafeInteger(dispatchedAtMs) ||
    dispatchedAtMs <= 0
  ) {
    return;
  }
  onDispatch?.(sessionId, promptId, dispatchedAtMs);
}

function makeKey(sessionId: string, promptId: string): string {
  return `${sessionId}\0${promptId}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class PromptDispatchWaiter {
  private readonly recorded = new Map<string, RecordedEntry>();
  private readonly settled = new Map<string, number>();
  private readonly waiters = new Map<string, Set<PendingWaiter>>();

  recordDispatch(
    sessionId: string,
    promptId: string,
    dispatchedAtMs: number,
  ): void {
    if (
      !sessionId ||
      !promptId ||
      !Number.isSafeInteger(dispatchedAtMs) ||
      dispatchedAtMs <= 0
    ) {
      return;
    }
    const now = Date.now();
    this.pruneExpired(now);
    const key = makeKey(sessionId, promptId);
    const existing = this.recorded.get(key);
    const effectiveMs = existing ? existing.dispatchedAtMs : dispatchedAtMs;
    if (!existing) {
      setBounded(
        this.recorded,
        key,
        { dispatchedAtMs, expiresAtMs: now + RECORDED_TTL_MS },
        MAX_TRACKED_ENTRIES,
      );
    }
    this.resolveWaiters(key, effectiveMs);
  }

  recordSettled(sessionId: string, promptId: string): void {
    if (!sessionId || !promptId) return;
    const now = Date.now();
    this.pruneExpired(now);
    const key = makeKey(sessionId, promptId);
    setBounded(this.settled, key, now + RECORDED_TTL_MS, MAX_TRACKED_ENTRIES);
    const alreadyDispatched = this.recorded.get(key)?.dispatchedAtMs;
    this.resolveWaiters(key, alreadyDispatched);
  }

  waitForDispatch(
    sessionId: string,
    promptId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const now = Date.now();
    this.pruneExpired(now);
    const key = makeKey(sessionId, promptId);

    const hit = this.recorded.get(key);
    if (hit !== undefined) {
      if (this.settled.has(key)) {
        this.recorded.delete(key);
        this.settled.delete(key);
      }
      return Promise.resolve(hit.dispatchedAtMs);
    }

    if (this.settled.has(key)) {
      return Promise.resolve(undefined);
    }

    if (signal?.aborted || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.resolve(undefined);
    }

    return new Promise<number | undefined>((resolve) => {
      let done = false;
      const finish = (value: number | undefined) => {
        if (done) return;
        done = true;
        waiter.cleanup();
        const set = this.waiters.get(key);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(key);
        }
        resolve(value);
      };

      const onAbort = () => finish(this.recorded.get(key)?.dispatchedAtMs);
      const timer = setTimeout(() => {
        finish(this.recorded.get(key)?.dispatchedAtMs);
      }, timeoutMs);
      timer.unref?.();

      const waiter: PendingWaiter = {
        resolve: finish,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };

      let set = this.waiters.get(key);
      if (!set) {
        set = new Set();
        this.waiters.set(key, set);
      }
      set.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  dispose(): void {
    for (const [key] of [...this.waiters]) {
      this.resolveWaiters(key, undefined);
    }
    this.waiters.clear();
    this.recorded.clear();
    this.settled.clear();
  }

  bindChannel(
    ownsSession: (sessionId: string) => boolean,
  ): (sessionId: string, promptId: string, dispatchedAtMs: number) => void {
    return (sessionId, promptId, dispatchedAtMs) => {
      if (ownsSession(sessionId)) {
        this.recordDispatch(sessionId, promptId, dispatchedAtMs);
      }
    };
  }

  private resolveWaiters(key: string, value: number | undefined): void {
    const set = this.waiters.get(key);
    if (!set) return;
    this.waiters.delete(key);
    for (const waiter of [...set]) {
      waiter.resolve(value);
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.recorded) {
      if (entry.expiresAtMs <= now) {
        this.recorded.delete(key);
      }
    }
    for (const [key, expiresAtMs] of this.settled) {
      if (expiresAtMs <= now) {
        this.settled.delete(key);
      }
    }
  }
}
