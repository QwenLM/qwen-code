/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

export interface PersistedWriteTask {
  readonly snapshotSize: number;
  readonly lastUpdated: string;
  readonly fileIdentityKey: string;
  readonly run: () => Promise<unknown>;
}

interface PendingFileSlot {
  timer?: ReturnType<typeof setTimeout>;
  firstQueuedAt: number;
  inFlight?: Promise<void>;
  pendingIndex?: PersistedWriteTask;
  pendingProjection?: PersistedWriteTask;
  flushRequested: boolean;
}

const slots = new Map<string, PendingFileSlot>();

let configuredDebounceMs: number | undefined;
let debounceMsForTest: number | undefined;

export function configurePersistedTranscriptWriteDebounceMs(
  debounceMs: number | undefined,
): void {
  if (debounceMs === undefined) {
    configuredDebounceMs = undefined;
    return;
  }
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new RangeError(
      `Persisted transcript write debounce must be a non-negative finite number, got ${debounceMs}`,
    );
  }
  configuredDebounceMs = Math.floor(debounceMs);
}

export function getPersistedTranscriptWriteDebounceMs(): number {
  return debounceMsForTest ?? configuredDebounceMs ?? 0;
}

export function setPersistedTranscriptWriteDebounceMsForTest(
  debounceMs: number | undefined,
): void {
  debounceMsForTest = debounceMs;
}

function makeSlotKey(runtimeBaseDir: string, filePath: string): string {
  return `${runtimeBaseDir}\0${filePath}`;
}

function pickLatestTask(
  existing: PersistedWriteTask | undefined,
  incoming: PersistedWriteTask,
): PersistedWriteTask {
  if (existing && existing.fileIdentityKey === incoming.fileIdentityKey) {
    if (incoming.lastUpdated < existing.lastUpdated) {
      return existing;
    }
    if (
      incoming.lastUpdated === existing.lastUpdated &&
      existing.snapshotSize > incoming.snapshotSize
    ) {
      return existing;
    }
  }
  return incoming;
}

function clearSlotTimer(slot: PendingFileSlot): void {
  if (slot.timer !== undefined) {
    clearTimeout(slot.timer);
    slot.timer = undefined;
  }
}

function hasPendingTasks(slot: PendingFileSlot): boolean {
  return (
    slot.pendingIndex !== undefined || slot.pendingProjection !== undefined
  );
}

function startSlotDrain(key: string, slot: PendingFileSlot): void {
  if (slot.inFlight) return;
  clearSlotTimer(slot);

  const drain = (async () => {
    try {
      while (hasPendingTasks(slot)) {
        const indexTask = slot.pendingIndex;
        const projectionTask = slot.pendingProjection;
        slot.pendingIndex = undefined;
        slot.pendingProjection = undefined;
        slot.firstQueuedAt = 0;

        if (indexTask) {
          try {
            await indexTask.run();
          } catch (error) {
            debugLogger.debug(
              `debounced transcript index persist failed key=${key}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        if (projectionTask) {
          try {
            await projectionTask.run();
          } catch (error) {
            debugLogger.debug(
              `debounced turn projection persist failed key=${key}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }

        // If new snapshots arrived while writing and we are not in an explicit
        // flush, yield back to the debounce scheduler so bursty writes coalesce.
        if (hasPendingTasks(slot) && !slot.flushRequested) {
          break;
        }
      }
    } finally {
      slot.inFlight = undefined;
      if (hasPendingTasks(slot)) {
        if (slot.flushRequested) {
          startSlotDrain(key, slot);
        } else {
          armSlotTimer(key, slot, getPersistedTranscriptWriteDebounceMs());
        }
      } else {
        slot.flushRequested = false;
        if (slots.get(key) === slot) {
          slots.delete(key);
        }
      }
    }
  })();

  slot.inFlight = drain;
}

function armSlotTimer(
  key: string,
  slot: PendingFileSlot,
  debounceMs: number,
): void {
  if (slot.inFlight || !hasPendingTasks(slot)) return;
  const now = Date.now();
  if (slot.firstQueuedAt === 0) {
    slot.firstQueuedAt = now;
  }
  const maxWaitMs = Math.max(debounceMs * 4, debounceMs);
  const elapsed = now - slot.firstQueuedAt;
  const delayMs = Math.max(0, Math.min(debounceMs, maxWaitMs - elapsed));

  clearSlotTimer(slot);
  if (delayMs === 0) {
    startSlotDrain(key, slot);
    return;
  }
  const timer = setTimeout(() => {
    slot.timer = undefined;
    startSlotDrain(key, slot);
  }, delayMs);
  timer.unref?.();
  slot.timer = timer;
}

export function schedulePersistedTranscriptWrite(params: {
  runtimeBaseDir: string;
  filePath: string;
  kind: 'index' | 'projection';
  task: PersistedWriteTask;
}): void {
  const debounceMs = getPersistedTranscriptWriteDebounceMs();
  const key = makeSlotKey(params.runtimeBaseDir, params.filePath);
  let slot = slots.get(key);
  if (!slot) {
    slot = { firstQueuedAt: 0, flushRequested: false };
    slots.set(key, slot);
  }
  if (params.kind === 'index') {
    slot.pendingIndex = pickLatestTask(slot.pendingIndex, params.task);
  } else {
    slot.pendingProjection = pickLatestTask(
      slot.pendingProjection,
      params.task,
    );
  }
  if (!slot.inFlight) {
    armSlotTimer(key, slot, debounceMs);
  }
}

export async function runOrSchedulePersistedTranscriptWrite(params: {
  runtimeBaseDir: string;
  filePath: string;
  kind: 'index' | 'projection';
  snapshotSize: number;
  lastUpdated: string;
  fileIdentity: { dev: number; ino: number };
  run: () => Promise<unknown>;
}): Promise<void> {
  if (getPersistedTranscriptWriteDebounceMs() > 0) {
    schedulePersistedTranscriptWrite({
      runtimeBaseDir: params.runtimeBaseDir,
      filePath: params.filePath,
      kind: params.kind,
      task: {
        snapshotSize: params.snapshotSize,
        lastUpdated: params.lastUpdated,
        fileIdentityKey: `${params.fileIdentity.dev}:${params.fileIdentity.ino}`,
        run: params.run,
      },
    });
    return;
  }
  await params.run();
}

export async function flushPersistedTranscriptWrites(): Promise<void> {
  while (true) {
    const active: Array<Promise<void>> = [];
    for (const [key, slot] of [...slots.entries()]) {
      slot.flushRequested = true;
      if (hasPendingTasks(slot) && !slot.inFlight) {
        startSlotDrain(key, slot);
      }
      if (slot.inFlight) {
        active.push(slot.inFlight);
      }
    }
    if (active.length === 0) break;
    await Promise.all(active);
  }
}

export function cancelPendingPersistedTranscriptWritesForTest(): void {
  for (const slot of slots.values()) {
    clearSlotTimer(slot);
    slot.pendingIndex = undefined;
    slot.pendingProjection = undefined;
    slot.flushRequested = false;
  }
  slots.clear();
}

export function resetPersistedTranscriptWriteSchedulerForTest(): void {
  cancelPendingPersistedTranscriptWritesForTest();
  configuredDebounceMs = undefined;
  debounceMsForTest = undefined;
}

export function getPendingPersistedTranscriptWriteCountForTest(): number {
  let count = 0;
  for (const slot of slots.values()) {
    if (slot.pendingIndex) count += 1;
    if (slot.pendingProjection) count += 1;
  }
  return count;
}
