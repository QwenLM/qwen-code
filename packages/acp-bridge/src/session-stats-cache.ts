/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionStatsStatus } from './status.js';

/**
 * Fresh snapshot lifetime for live `getSessionStatsStatus` lookups.
 * Bounded to the shortest client poll interval (`TokenUsagePanel` polls every
 * 2,000 ms; `ComposerUsageStats` polls every 5,000 ms) so a genuinely stuck
 * agent child is never masked for longer than one poll interval.
 */
export const SESSION_STATS_CACHE_TTL_MS = 2_000;

interface SessionStatsCacheState {
  generation: number;
  snapshot?: {
    generation: number;
    value: ServeSessionStatsStatus;
    expiresAt: number;
  };
  inFlight?: {
    generation: number;
    promise: Promise<ServeSessionStatsStatus>;
  };
}

export interface SessionStatsCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

/**
 * Per-`SessionEntry` short-TTL cache and single-flight coalescer for
 * `getSessionStatsStatus`. Keyed by live entry identity via `WeakMap` so
 * closed or recreated sessions never inherit prior cached snapshots.
 */
export class SessionStatsCache {
  private readonly states = new WeakMap<object, SessionStatsCacheState>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: SessionStatsCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? SESSION_STATS_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get(
    entry: object,
    fetcher: () => Promise<ServeSessionStatsStatus>,
  ): Promise<ServeSessionStatsStatus> {
    let state = this.states.get(entry);
    if (!state) {
      state = { generation: 0 };
      this.states.set(entry, state);
    }

    const now = this.now();
    if (
      state.snapshot &&
      state.snapshot.generation === state.generation &&
      now < state.snapshot.expiresAt
    ) {
      return Promise.resolve(state.snapshot.value);
    }

    if (state.inFlight && state.inFlight.generation === state.generation) {
      return state.inFlight.promise;
    }

    const requestGeneration = state.generation;
    const invoke = async (): Promise<ServeSessionStatsStatus> => fetcher();
    const promise = invoke()
      .then((value) => {
        if (state.generation === requestGeneration) {
          state.snapshot = {
            generation: requestGeneration,
            value,
            expiresAt: this.now() + this.ttlMs,
          };
        }
        return value;
      })
      .finally(() => {
        if (state.inFlight?.promise === promise) {
          state.inFlight = undefined;
        }
      });

    state.inFlight = { generation: requestGeneration, promise };
    return promise;
  }

  /**
   * Invalidates any cached snapshot and detaches any pre-invalidation in-flight
   * fetch so subsequent callers (such as post-turn token accounting) always
   * observe fresh stats from the agent child.
   */
  invalidate(entry: object): void {
    const state = this.states.get(entry);
    if (!state) return;
    state.generation += 1;
    state.snapshot = undefined;
    state.inFlight = undefined;
  }
}
