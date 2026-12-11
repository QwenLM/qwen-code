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
  let disposed = false;

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
      currentIntervalMs = undefined;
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
    if (timer !== undefined && currentIntervalMs === next.intervalMs) {
      return;
    }
    const startingFromIdle = timer === undefined;
    if (timer !== undefined) {
      clearInterval(timer);
    }
    currentIntervalMs = next.intervalMs;
    timer = setInterval(tick, next.intervalMs);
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
  sharedReaper?: SharedSessionReaper;
  hasSessions: () => boolean;
  reap: () => void;
  writeLine?: (line: string) => void;
}): BridgeSessionReaperController {
  if (opts.intervalMs <= 0) {
    return {
      sync() {},
      stop() {},
    };
  }

  if (opts.sharedReaper) {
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

  const writeLine = opts.writeLine ?? writeStderrLine;
  let localTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const stopLocal = (): void => {
    if (localTimer !== undefined) {
      clearInterval(localTimer);
      localTimer = undefined;
    }
  };

  return {
    sync() {
      if (stopped || !opts.hasSessions()) {
        stopLocal();
        return;
      }
      if (localTimer !== undefined) return;
      writeLine(
        `qwen serve: session reaper started ` +
          `(interval ${opts.intervalMs}ms, ` +
          `idle threshold ${opts.idleTimeoutMs}ms)`,
      );
      localTimer = setInterval(() => {
        if (stopped || !opts.hasSessions()) {
          stopLocal();
          return;
        }
        try {
          opts.reap();
        } catch (error: unknown) {
          const message =
            error instanceof Error ? error.message : String(error);
          writeLine(`qwen serve: session reaper failed: ${message}`);
        }
        if (!opts.hasSessions()) {
          stopLocal();
        }
      }, opts.intervalMs);
      localTimer.unref?.();
    },
    stop() {
      stopped = true;
      stopLocal();
    },
  };
}
