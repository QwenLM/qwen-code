/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Zero-dependency tuning constants and validators shared by `acp-bridge` and
// `qwen serve` startup/validation paths. Keeping this module free of
// `@qwen-code/qwen-code-core` and `node:*` imports preserves the lightweight
// daemon boot module graph and test isolation.

export const MAX_DETACHED_RETAINED_SESSIONS = 4;
export const MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS =
  MAX_DETACHED_RETAINED_SESSIONS;
export const MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS = 16;

export const DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS = 15_000;

/**
 * Derives an adaptive detached-retention ceiling from the configured
 * `maxSessions` budget: `clamp(Math.floor(maxSessions / 4), 4, 16)`.
 * Unlimited sentinels (`Infinity` or `0`) resolve to the upper adaptive
 * ceiling (`16`); other non-finite inputs fail safe to the lower bound (`4`).
 */
export function deriveAdaptiveMaxDetachedRetainedSessions(
  maxSessions: number,
): number {
  if (maxSessions === Number.POSITIVE_INFINITY || maxSessions === 0) {
    return MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS;
  }
  if (!Number.isFinite(maxSessions)) {
    return MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS;
  }
  const quarter = Math.floor(maxSessions / 4);
  return Math.min(
    MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS,
    Math.max(MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS, quarter),
  );
}

/**
 * Resolves the effective detached-retention session cap.
 *
 * - An explicit non-negative integer (including `0` to disable detached
 *   retention) or `Infinity` is validated and returned verbatim; any other
 *   explicit value throws `TypeError` (fail-closed).
 * - When omitted (`undefined`), callers that passed an explicit `maxSessions`
 *   budget or opt into `adaptiveWhenUnset` (such as `qwen serve`) derive
 *   `clamp(Math.floor(maxSessions / 4), 4, 16)`. Bare bridge embedders that
 *   omit both retain the legacy default of `4`.
 */
export function resolveMaxDetachedRetainedSessions(
  explicit: number | undefined,
  options?: {
    maxSessions?: number;
    configuredMaxSessions?: number;
    adaptiveWhenUnset?: boolean;
  },
): number {
  if (explicit !== undefined) {
    if (explicit === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY;
    }
    if (!Number.isInteger(explicit) || explicit < 0) {
      throw new TypeError(
        `Invalid maxDetachedRetainedSessions: ${explicit}. Must be a non-negative integer or Infinity.`,
      );
    }
    return explicit;
  }
  if (
    options?.adaptiveWhenUnset === true ||
    options?.configuredMaxSessions !== undefined
  ) {
    const basis = options.maxSessions ?? options.configuredMaxSessions ?? 0;
    return deriveAdaptiveMaxDetachedRetainedSessions(basis);
  }
  return MAX_DETACHED_RETAINED_SESSIONS;
}

export function resolveGeneratedUiRefreshCacheTtlMs(
  value: number | undefined,
): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new TypeError(
      `Invalid generatedUiRefreshCacheTtlMs: ${value}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
    );
  }
  return value;
}
