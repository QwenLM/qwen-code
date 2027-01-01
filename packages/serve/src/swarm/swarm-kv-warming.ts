/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SwarmKvCacheWarmingConfig,
  SwarmKvCacheWarmingStatus,
} from './types.js';

export const DEFAULT_SWARM_KV_WARMING_INTERVAL_MS = 240_000;
export const MIN_SWARM_KV_WARMING_INTERVAL_MS = 1_000;
export const MAX_SWARM_KV_WARMING_INTERVAL_MS = 3_600_000;
export const DEFAULT_SWARM_KV_WARMING_MIN_CONTEXT_TOKENS = 32_000;
export const SWARM_KV_WARMING_MAX_CONSECUTIVE_FAILURES = 3;
export const SWARM_KV_WARMING_PROMPT = 'Reply with OK only (cache keep-alive).';

export interface ResolvedSwarmKvCacheWarmingConfig {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly minContextTokens: number;
}

export function normalizeKvCacheWarmingConfig(
  input?: SwarmKvCacheWarmingConfig,
  options?: { allowSubSecondInterval?: boolean },
): ResolvedSwarmKvCacheWarmingConfig {
  const enabled = input?.enabled === true;

  let intervalMs = DEFAULT_SWARM_KV_WARMING_INTERVAL_MS;
  if (input?.intervalMs !== undefined) {
    const minMs = options?.allowSubSecondInterval
      ? 1
      : MIN_SWARM_KV_WARMING_INTERVAL_MS;
    if (
      typeof input.intervalMs !== 'number' ||
      !Number.isFinite(input.intervalMs) ||
      !Number.isInteger(input.intervalMs) ||
      input.intervalMs < minMs ||
      input.intervalMs > MAX_SWARM_KV_WARMING_INTERVAL_MS
    ) {
      throw new Error(
        `\`kvCacheWarming.intervalMs\` must be an integer between ${minMs} and ${MAX_SWARM_KV_WARMING_INTERVAL_MS}.`,
      );
    }
    intervalMs = input.intervalMs;
  }

  let minContextTokens = DEFAULT_SWARM_KV_WARMING_MIN_CONTEXT_TOKENS;
  if (input?.minContextTokens !== undefined) {
    if (
      typeof input.minContextTokens !== 'number' ||
      !Number.isFinite(input.minContextTokens) ||
      !Number.isInteger(input.minContextTokens) ||
      input.minContextTokens < 0
    ) {
      throw new Error(
        '`kvCacheWarming.minContextTokens` must be a non-negative integer.',
      );
    }
    minContextTokens = input.minContextTokens;
  }

  return { enabled, intervalMs, minContextTokens };
}

export interface SwarmKvWarmingControllerOptions {
  readonly config: ResolvedSwarmKvCacheWarmingConfig;
  readonly isEligible: () => Promise<boolean>;
  readonly readContextTokens: () => Promise<number | null>;
  readonly warmContext: (signal: AbortSignal) => Promise<boolean>;
  readonly onWarmed?: () => void;
  readonly maxConsecutiveFailures?: number;
  readonly now?: () => number;
}

/**
 * Adaptive periodic KV-cache warmer for a parked Swarm coordinator.
 *
 * Opt-in only (`config.enabled === true`). Arms a single unref'd timer while
 * the coordinator is parked (`waiting`) and at least one worker is actively
 * `working`. Immediately cancels the timer and aborts any in-flight warming
 * probe when the coordinator wakes, when all workers go idle, or when the
 * Swarm stops.
 */
export class SwarmKvWarmingController {
  private readonly config: ResolvedSwarmKvCacheWarmingConfig;
  private readonly isEligible: () => Promise<boolean>;
  private readonly readContextTokens: () => Promise<number | null>;
  private readonly warmContext: (signal: AbortSignal) => Promise<boolean>;
  private readonly onWarmed?: () => void;
  private readonly maxConsecutiveFailures: number;
  private readonly now: () => number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightAbort: AbortController | null = null;
  private inFlight = false;
  private suppressedBelowThreshold = false;
  private warmCount = 0;
  private skippedBelowThresholdCount = 0;
  private consecutiveFailures = 0;
  private lastWarmedAt?: number;
  private lastContextTokens?: number;
  private disposed = false;

  constructor(options: SwarmKvWarmingControllerOptions) {
    this.config = options.config;
    this.isEligible = options.isEligible;
    this.readContextTokens = options.readContextTokens;
    this.warmContext = options.warmContext;
    this.onWarmed = options.onWarmed;
    this.maxConsecutiveFailures =
      options.maxConsecutiveFailures ??
      SWARM_KV_WARMING_MAX_CONSECUTIVE_FAILURES;
    this.now = options.now ?? Date.now;
  }

  getStatus(): SwarmKvCacheWarmingStatus {
    return {
      enabled: this.config.enabled,
      intervalMs: this.config.intervalMs,
      minContextTokens: this.config.minContextTokens,
      warmingActive: this.timer !== null || this.inFlight,
      warmCount: this.warmCount,
      skippedBelowThresholdCount: this.skippedBelowThresholdCount,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.lastWarmedAt !== undefined
        ? { lastWarmedAt: this.lastWarmedAt }
        : {}),
      ...(this.lastContextTokens !== undefined
        ? { lastContextTokens: this.lastContextTokens }
        : {}),
    };
  }

  arm(): void {
    if (
      this.disposed ||
      !this.config.enabled ||
      this.timer !== null ||
      this.inFlight ||
      this.suppressedBelowThreshold ||
      this.consecutiveFailures >= this.maxConsecutiveFailures
    ) {
      return;
    }
    this.scheduleNext(this.nextDelayMs());
  }

  cancel(options?: { resetCycle?: boolean }): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightAbort !== null) {
      this.inFlightAbort.abort();
      this.inFlightAbort = null;
    }
    this.inFlight = false;
    if (options?.resetCycle) {
      this.consecutiveFailures = 0;
      this.suppressedBelowThreshold = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel({ resetCycle: true });
  }

  private nextDelayMs(): number {
    if (this.consecutiveFailures <= 0) return this.config.intervalMs;
    const multiplier = Math.min(4, 2 ** this.consecutiveFailures);
    return Math.min(
      this.config.intervalMs * multiplier,
      MAX_SWARM_KV_WARMING_INTERVAL_MS,
    );
  }

  private scheduleNext(delayMs: number): void {
    if (this.disposed || !this.config.enabled || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async runTick(): Promise<void> {
    if (this.disposed || !this.config.enabled || this.inFlight) return;
    const abort = new AbortController();
    this.inFlight = true;
    this.inFlightAbort = abort;
    let shouldReschedule = false;

    try {
      const eligible = await this.isEligible();
      if (!eligible || this.disposed || abort.signal.aborted) {
        return;
      }

      const tokens = await this.readContextTokens();
      if (this.disposed || abort.signal.aborted) {
        return;
      }
      if (tokens !== null && Number.isFinite(tokens) && tokens >= 0) {
        this.lastContextTokens = tokens;
      }

      if (tokens === null || tokens < this.config.minContextTokens) {
        this.skippedBelowThresholdCount += 1;
        this.suppressedBelowThreshold = true;
        return;
      }

      const stillEligible = await this.isEligible();
      if (!stillEligible || this.disposed || abort.signal.aborted) {
        return;
      }

      const warmed = await this.warmContext(abort.signal);
      if (this.disposed || abort.signal.aborted) {
        return;
      }

      if (warmed) {
        this.consecutiveFailures = 0;
        this.warmCount += 1;
        this.lastWarmedAt = this.now();
        this.onWarmed?.();
      } else {
        this.consecutiveFailures += 1;
      }
      shouldReschedule = true;
    } catch {
      if (!this.disposed && !abort.signal.aborted) {
        this.consecutiveFailures += 1;
        shouldReschedule = true;
      }
    } finally {
      if (this.inFlightAbort === abort) {
        this.inFlight = false;
        this.inFlightAbort = null;
      }
    }

    if (
      shouldReschedule &&
      !this.disposed &&
      !abort.signal.aborted &&
      this.consecutiveFailures < this.maxConsecutiveFailures
    ) {
      const stillEligible = await this.isEligible().catch(() => false);
      if (
        stillEligible &&
        !this.disposed &&
        !abort.signal.aborted &&
        !this.inFlight &&
        this.timer === null
      ) {
        this.scheduleNext(this.nextDelayMs());
      }
    }
  }
}
