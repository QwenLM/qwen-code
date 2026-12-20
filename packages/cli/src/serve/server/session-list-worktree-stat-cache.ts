/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface WorktreeMarkerFileStamp {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface SharedMarkerEntry {
  sessionId: string;
  stamp: WorktreeMarkerFileStamp;
}

interface InFlightStatEntry<T> {
  promise: Promise<T>;
}

const MAX_SHARED_MARKER_STAMPS = 2_048;

const sharedMarkerStamps = new Map<string, SharedMarkerEntry>();
const inFlightStats = new Map<string, InFlightStatEntry<unknown>>();

export function getSharedWorktreeMarkerStamp(
  markerPath: string,
  sessionId: string,
): WorktreeMarkerFileStamp | undefined {
  const entry = sharedMarkerStamps.get(markerPath);
  if (entry === undefined || entry.sessionId !== sessionId) {
    return undefined;
  }
  sharedMarkerStamps.delete(markerPath);
  sharedMarkerStamps.set(markerPath, entry);
  return entry.stamp;
}

export function setSharedWorktreeMarkerStamp(
  markerPath: string,
  sessionId: string,
  stamp: WorktreeMarkerFileStamp,
): void {
  sharedMarkerStamps.delete(markerPath);
  while (sharedMarkerStamps.size >= MAX_SHARED_MARKER_STAMPS) {
    const oldest = sharedMarkerStamps.keys().next().value;
    if (oldest === undefined) break;
    sharedMarkerStamps.delete(oldest);
  }
  sharedMarkerStamps.set(markerPath, { sessionId, stamp });
}

export function deleteSharedWorktreeMarkerStamp(markerPath: string): void {
  sharedMarkerStamps.delete(markerPath);
}

/**
 * Deduplicates overlapping worktree stat/realpath/marker probes for the same
 * path while isolating individual caller aborts.
 */
export function runWorktreeStatSingleFlight<T>(
  key: string,
  signal: AbortSignal | undefined,
  runner: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  let entry = inFlightStats.get(key) as InFlightStatEntry<T> | undefined;
  if (entry === undefined) {
    let runPromise: Promise<T>;
    try {
      runPromise = runner();
    } catch (error) {
      runPromise = Promise.reject(error);
    }
    const created: InFlightStatEntry<T> = {
      promise: runPromise.finally(() => {
        if (inFlightStats.get(key) === created) {
          inFlightStats.delete(key);
        }
      }),
    };
    created.promise.catch(() => undefined);
    inFlightStats.set(key, created as InFlightStatEntry<unknown>);
    entry = created;
  }
  if (!signal) {
    return entry.promise;
  }
  const active = entry;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void active.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function clearWorktreeStatCache(): void {
  sharedMarkerStamps.clear();
  inFlightStats.clear();
}
