/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { isIndexBudgetRefusal } from './session-transcript-limits.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

const COLD_NATIVE_SELECT_SEEN_MAX_ENTRIES = 256;
const COLD_NATIVE_INDEX_REFUSED_MAX_ENTRIES = 256;
const COLD_NATIVE_WARM_MAX_QUEUED = 8;

export interface ColdNativeFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface ColdNativeWarmTarget {
  readonly filePath: string;
  readonly fileIdentity: ColdNativeFileIdentity;
  readonly snapshotSize: number;
  readonly lastUpdated: string;
  readonly runtimeBaseDir?: string;
  readonly allowPersistedIndexCache: boolean;
}

export interface ColdNativeIndexWarmTask extends ColdNativeWarmTarget {
  readonly run: (signal: AbortSignal) => Promise<unknown>;
}

interface QueuedColdNativeWarm {
  readonly slotKey: string;
  readonly snapshotKey: string;
  readonly run: (signal: AbortSignal) => Promise<unknown>;
}

interface ActiveColdNativeWarm {
  readonly slotKey: string;
  readonly snapshotKey: string;
  readonly controller: AbortController;
  promise: Promise<void>;
}

const coldNativeSelectSeen = new Map<string, number>();
const coldNativeIndexRefused = new Set<string>();
const coldNativeAdmissionCooldown = new Map<string, number>();
const pendingQueue = new Map<string, QueuedColdNativeWarm>();
let activeWarm: ActiveColdNativeWarm | undefined;
let scheduleTimer: ReturnType<typeof setTimeout> | undefined;

function makeFileKey(
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
): string {
  return `${filePath}\0${fileIdentity.dev}:${fileIdentity.ino}`;
}

function pruneExpiredEntries(map: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= now) {
      map.delete(key);
    }
  }
}

function recordPermanentIndexRefusal(key: string): void {
  coldNativeAdmissionCooldown.delete(key);
  coldNativeIndexRefused.add(key);
  while (coldNativeIndexRefused.size > COLD_NATIVE_INDEX_REFUSED_MAX_ENTRIES) {
    const oldest = coldNativeIndexRefused.values().next().value;
    if (oldest === undefined) break;
    coldNativeIndexRefused.delete(oldest);
  }
}

function isColdNativeAccessSuppressed(key: string, now: number): boolean {
  if (coldNativeIndexRefused.has(key)) return true;
  const cooldownUntil = coldNativeAdmissionCooldown.get(key);
  if (cooldownUntil === undefined) return false;
  if (cooldownUntil <= now) {
    coldNativeAdmissionCooldown.delete(key);
    return false;
  }
  return true;
}

export function isColdNativeSelectAccessSuppressed(
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
  now = Date.now(),
): boolean {
  return isColdNativeAccessSuppressed(makeFileKey(filePath, fileIdentity), now);
}

export function hasColdNativeSelectAccess(
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
  now = Date.now(),
): boolean {
  const key = makeFileKey(filePath, fileIdentity);
  if (isColdNativeAccessSuppressed(key, now)) return false;
  const expiresAt = coldNativeSelectSeen.get(key);
  if (expiresAt === undefined) {
    return false;
  }
  if (expiresAt <= now) {
    coldNativeSelectSeen.delete(key);
    return false;
  }
  coldNativeSelectSeen.delete(key);
  coldNativeSelectSeen.set(key, expiresAt);
  return true;
}

export function noteColdNativeSelectAccess(
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
  ttlMs: number,
  now = Date.now(),
): void {
  if (coldNativeSelectSeen.size >= COLD_NATIVE_SELECT_SEEN_MAX_ENTRIES) {
    pruneExpiredEntries(coldNativeSelectSeen, now);
  }
  const key = makeFileKey(filePath, fileIdentity);
  coldNativeSelectSeen.delete(key);
  coldNativeSelectSeen.set(key, now + ttlMs);
  while (coldNativeSelectSeen.size > COLD_NATIVE_SELECT_SEEN_MAX_ENTRIES) {
    const oldest = coldNativeSelectSeen.keys().next().value;
    if (oldest === undefined) break;
    coldNativeSelectSeen.delete(oldest);
  }
}

// An index refused by its hard byte budget refuses every later build for the
// same file, so the marker must stop diverting reads from the native reader.
export function noteColdNativeIndexRefusal(
  error: unknown,
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
): void {
  if (!isIndexBudgetRefusal(error)) return;
  const key = makeFileKey(filePath, fileIdentity);
  coldNativeSelectSeen.delete(key);
  if (error.retryable) return;
  recordPermanentIndexRefusal(key);
}

// An index rejected by in-memory cache admission cannot be served from memory:
// drop diversion (permanently when the entry alone exceeds its class budget, or
// for one cache TTL when sibling entries temporarily fill the class) so repeat
// reads stay on fast native paging instead of rebuilding/hydrating every page.
export function noteColdNativeAdmissionRefusal(
  filePath: string,
  fileIdentity: ColdNativeFileIdentity,
  options: { permanent: boolean; ttlMs?: number; now?: number },
): void {
  const key = makeFileKey(filePath, fileIdentity);
  coldNativeSelectSeen.delete(key);
  if (options.permanent) {
    recordPermanentIndexRefusal(key);
    return;
  }
  const ttlMs = options.ttlMs ?? 0;
  if (ttlMs <= 0) return;
  const now = options.now ?? Date.now();
  if (
    coldNativeAdmissionCooldown.size >= COLD_NATIVE_INDEX_REFUSED_MAX_ENTRIES
  ) {
    pruneExpiredEntries(coldNativeAdmissionCooldown, now);
  }
  coldNativeAdmissionCooldown.delete(key);
  coldNativeAdmissionCooldown.set(key, now + ttlMs);
  while (
    coldNativeAdmissionCooldown.size > COLD_NATIVE_INDEX_REFUSED_MAX_ENTRIES
  ) {
    const oldest = coldNativeAdmissionCooldown.keys().next().value;
    if (oldest === undefined) break;
    coldNativeAdmissionCooldown.delete(oldest);
  }
}

function enqueueTask(task: QueuedColdNativeWarm): void {
  if (
    !pendingQueue.has(task.slotKey) &&
    pendingQueue.size >= COLD_NATIVE_WARM_MAX_QUEUED
  ) {
    const oldest = pendingQueue.keys().next().value;
    if (oldest !== undefined) {
      pendingQueue.delete(oldest);
    }
  }
  pendingQueue.set(task.slotKey, task);
}

function armWarmTimer(): void {
  if (activeWarm !== undefined || scheduleTimer !== undefined) {
    return;
  }
  if (pendingQueue.size === 0) {
    return;
  }
  // Yield a macrotask before starting the background index build so the cold
  // caller finishes returning and short-lived processes can exit (unref).
  const timer = setTimeout(() => {
    scheduleTimer = undefined;
    drainColdNativeIndexWarms();
  }, 0);
  timer.unref?.();
  scheduleTimer = timer;
}

function drainColdNativeIndexWarms(): void {
  // Run at most one background warm at a time so at least one permit in the
  // 2-permit transcript build semaphore stays free for foreground requests.
  while (activeWarm === undefined && pendingQueue.size > 0) {
    const next = pendingQueue.entries().next().value;
    if (!next) break;
    const [slotKey, task] = next;
    pendingQueue.delete(slotKey);
    const controller = new AbortController();
    const current: ActiveColdNativeWarm = {
      slotKey,
      snapshotKey: task.snapshotKey,
      controller,
      promise: Promise.resolve(),
    };
    activeWarm = current;
    const promise = (async () => {
      try {
        await task.run(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) {
          debugLogger.debug(
            `cold native background index warm skipped slot=${slotKey}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      } finally {
        if (activeWarm === current) {
          activeWarm = undefined;
          armWarmTimer();
        }
      }
    })();
    current.promise = promise;
    return;
  }
}

export function scheduleColdNativeIndexWarm(
  task: ColdNativeIndexWarmTask,
): void {
  const queued: QueuedColdNativeWarm = {
    slotKey: `${task.allowPersistedIndexCache ? (task.runtimeBaseDir ?? '') : ''}\0${task.filePath}`,
    snapshotKey: `${task.fileIdentity.dev}:${task.fileIdentity.ino}:${task.snapshotSize}:${task.lastUpdated}`,
    run: task.run,
  };
  if (
    activeWarm !== undefined &&
    activeWarm.slotKey === queued.slotKey &&
    !activeWarm.controller.signal.aborted
  ) {
    if (activeWarm.snapshotKey === queued.snapshotKey) {
      pendingQueue.delete(queued.slotKey);
      return;
    }
    enqueueTask(queued);
    activeWarm.controller.abort(
      new DOMException(
        'Superseded by newer cold native snapshot',
        'AbortError',
      ),
    );
    return;
  }
  enqueueTask(queued);
  armWarmTimer();
}

export function noteColdNativeRestoreAndWarm(
  target: ColdNativeWarmTarget,
  ttlMs: number,
  warm: (
    params: ColdNativeWarmTarget & { signal: AbortSignal },
  ) => Promise<unknown>,
): void {
  if (
    isColdNativeSelectAccessSuppressed(target.filePath, target.fileIdentity)
  ) {
    return;
  }
  noteColdNativeSelectAccess(target.filePath, target.fileIdentity, ttlMs);
  scheduleColdNativeIndexWarm({
    ...target,
    run: (signal) => warm({ ...target, signal }),
  });
}

export async function flushColdNativeIndexWarmsForTest(): Promise<void> {
  while (
    scheduleTimer !== undefined ||
    pendingQueue.size > 0 ||
    activeWarm !== undefined
  ) {
    if (scheduleTimer !== undefined) {
      clearTimeout(scheduleTimer);
      scheduleTimer = undefined;
    }
    if (activeWarm === undefined && pendingQueue.size > 0) {
      drainColdNativeIndexWarms();
    }
    if (activeWarm !== undefined) {
      await activeWarm.promise;
    }
  }
}

export function resetColdNativeSelectWarmStateForTest(): void {
  coldNativeSelectSeen.clear();
  coldNativeIndexRefused.clear();
  coldNativeAdmissionCooldown.clear();
  if (scheduleTimer !== undefined) {
    clearTimeout(scheduleTimer);
    scheduleTimer = undefined;
  }
  pendingQueue.clear();
  if (activeWarm !== undefined) {
    const toAbort = activeWarm;
    activeWarm = undefined;
    toAbort.controller.abort(
      new DOMException('Reset cold native warm state', 'AbortError'),
    );
  }
}
