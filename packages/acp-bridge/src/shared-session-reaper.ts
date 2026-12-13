/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeStderrLine } from './internal/stderrLine.js';

export interface SessionReaperParticipant {
  readonly intervalMs: number;
  readonly idleTimeoutMs: number;
  hasSessions(): boolean;
  reap(): void;
}

export interface SharedSessionReaper {
  register(participant: SessionReaperParticipant): () => void;
  notifyActive(participant: SessionReaperParticipant): void;
  notifyIdle(participant: SessionReaperParticipant): void;
  readonly activeCount: number;
  readonly timerActive: boolean;
  dispose(): void;
}

export interface BridgeSessionReaperController {
  sync(): void;
  stop(): void;
}

function assertReaperIntervalMs(intervalMs: number): void {
  if (intervalMs <= 0) return;
  if (!Number.isFinite(intervalMs) || intervalMs > 2_147_483_647) {
    throw new RangeError(
      `session reaper intervalMs must be finite and <= 2147483647ms, got ${intervalMs}`,
    );
  }
}

export function createSharedSessionReaper(
  options: {
    writeLine?: (line: string) => void;
  } = {},
): SharedSessionReaper {
  const writeLine = options.writeLine ?? writeStderrLine;
  const participants = new Set<SessionReaperParticipant>();
  const active = new Map<SessionReaperParticipant, { lastTickAt: number }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let currentIntervalMs: number | undefined;
  let currentDelayMs: number | undefined;
  let disposed = false;

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
      currentIntervalMs = undefined;
      currentDelayMs = undefined;
    }
  };

  const computeMinInterval = ():
    | { intervalMs: number; idleTimeoutMs: number }
    | undefined => {
    let minIntervalMs: number | undefined;
    let idleTimeoutMs = 0;
    for (const participant of active.keys()) {
      if (participant.intervalMs <= 0) continue;
      if (
        minIntervalMs === undefined ||
        participant.intervalMs < minIntervalMs
      ) {
        minIntervalMs = participant.intervalMs;
        idleTimeoutMs = participant.idleTimeoutMs;
      }
    }
    return minIntervalMs === undefined
      ? undefined
      : { intervalMs: minIntervalMs, idleTimeoutMs };
  };

  const tick = (): void => {
    if (disposed) {
      stopTimer();
      return;
    }
    const now = Date.now();
    const intervalAtTick = currentIntervalMs;
    for (const [participant, state] of Array.from(active.entries())) {
      if (!participants.has(participant) || !participant.hasSessions()) {
        active.delete(participant);
        continue;
      }
      if (
        participant.intervalMs !== intervalAtTick &&
        now - state.lastTickAt < participant.intervalMs
      ) {
        continue;
      }
      state.lastTickAt = now;
      try {
        participant.reap();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        writeLine(`qwen serve: session reaper failed: ${message}`);
      }
      if (!participant.hasSessions()) {
        active.delete(participant);
      }
    }
    syncTimer();
  };

  const syncTimer = (): void => {
    if (disposed || active.size === 0) {
      stopTimer();
      return;
    }
    const next = computeMinInterval();
    if (!next) {
      stopTimer();
      return;
    }
    if (
      timer !== undefined &&
      currentIntervalMs === next.intervalMs &&
      currentDelayMs === next.intervalMs
    ) {
      return;
    }
    const startingFromIdle = timer === undefined;
    if (timer !== undefined) {
      clearInterval(timer);
    }
    currentIntervalMs = next.intervalMs;
    const now = Date.now();
    let delay = next.intervalMs;
    for (const [participant, state] of active) {
      // Rescaling must not restart a participant's elapsed wait.
      delay = Math.min(
        delay,
        Math.max(0, participant.intervalMs - (now - state.lastTickAt)),
      );
    }
    currentDelayMs = delay;
    timer = setInterval(tick, delay);
    timer.unref?.();
    if (startingFromIdle) {
      writeLine(
        `qwen serve: session reaper started ` +
          `(interval ${next.intervalMs}ms, ` +
          `idle threshold ${next.idleTimeoutMs}ms)`,
      );
    }
  };

  return {
    register(participant) {
      if (disposed || participant.intervalMs <= 0) {
        return () => {};
      }
      assertReaperIntervalMs(participant.intervalMs);
      participants.add(participant);
      return () => {
        participants.delete(participant);
        if (active.delete(participant)) {
          syncTimer();
        }
      };
    },

    notifyActive(participant) {
      if (
        disposed ||
        participant.intervalMs <= 0 ||
        !participants.has(participant) ||
        !participant.hasSessions()
      ) {
        return;
      }
      assertReaperIntervalMs(participant.intervalMs);
      if (!active.has(participant)) {
        active.set(participant, { lastTickAt: Date.now() });
        syncTimer();
      }
    },

    notifyIdle(participant) {
      if (active.delete(participant)) {
        syncTimer();
      }
    },

    get activeCount() {
      return active.size;
    },

    get timerActive() {
      return timer !== undefined;
    },

    dispose() {
      disposed = true;
      participants.clear();
      active.clear();
      stopTimer();
    },
  };
}

export function createBridgeSessionReaperController(opts: {
  intervalMs: number;
  idleTimeoutMs: number;
  sharedReaper: SharedSessionReaper;
  hasSessions: () => boolean;
  reap: () => void;
}): BridgeSessionReaperController {
  if (opts.intervalMs <= 0) {
    return {
      sync() {},
      stop() {},
    };
  }

  const sharedReaper = opts.sharedReaper;
  const participant: SessionReaperParticipant = {
    intervalMs: opts.intervalMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    hasSessions: opts.hasSessions,
    reap: opts.reap,
  };
  let stopped = false;
  const unregister = sharedReaper.register(participant);
  return {
    sync() {
      if (stopped) return;
      if (opts.hasSessions()) {
        sharedReaper.notifyActive(participant);
      } else {
        sharedReaper.notifyIdle(participant);
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      unregister();
    },
  };
}
