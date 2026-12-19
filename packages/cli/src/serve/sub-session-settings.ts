/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeStderrLine } from '../utils/stdioHelpers.js';

// The optional integer `serve.*` sub-session settings readers, extracted
// from run-qwen-serve.ts so the launcher file stays within its
// size-ratchet pin.

/**
 * Shared contract for the optional integer `serve.*` settings: an absent key
 * yields no override (the built-in default applies), an integer at or above
 * `min` is honored, and anything else is reported through `onWarning`
 * (matching the other settings-load fallback sites in the launcher) and falls
 * back to the built-in default, so an operator who mistypes a value sees the
 * fallback instead of silently running on the default.
 */
function intSetting(
  key: string,
  value: unknown,
  min: number,
  expectedText: string,
  onWarning: (message: string) => void,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= min) {
    return value;
  }
  onWarning(
    `qwen serve: ignoring invalid ${key} (${JSON.stringify(value)}); ` +
      `${expectedText}, falling back to the built-in default.`,
  );
  return undefined;
}

/**
 * Reads the optional sub-session concurrency and depth limits. Only
 * positive integers are honored; anything else falls back to the launcher's
 * built-in defaults. A present-but-invalid value is reported through
 * `onWarning` (matching the other settings-load fallback sites in this file)
 * so an operator who mistypes a cap sees the fallback instead of silently
 * running on the default. Caps are a daemon-resource control, so an untrusted
 * workspace's settings (skipped at load time) must not raise them — the
 * caller passes the already trust-filtered merged settings.
 */
export function subSessionConcurrencyCapsFromSettings(
  serve: {
    maxConcurrentSubSessionsPerCaller?: unknown;
    maxConcurrentSubSessionsTotal?: unknown;
    maxSubSessionDepth?: unknown;
  },
  onWarning: (message: string) => void = writeStderrLine,
): {
  maxConcurrentPerCaller?: number;
  maxConcurrentTotal?: number;
  maxSubSessionDepth?: number;
} {
  const asCap = (
    key: string,
    value: unknown,
    maximum = Infinity,
  ): number | undefined => {
    if (value === undefined) return undefined;
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= maximum
    ) {
      return value;
    }
    const range =
      maximum === Infinity
        ? 'a positive integer'
        : `an integer between 1 and ${maximum}`;
    onWarning(
      `qwen serve: ignoring invalid ${key} (${JSON.stringify(value)}); ` +
        `expected ${range}, falling back to the built-in default.`,
    );
    return undefined;
  };
  const maxSubSessionDepth = asCap(
    'maxSubSessionDepth',
    serve.maxSubSessionDepth,
    100,
  );
  const maxConcurrentPerCaller = asCap(
    'maxConcurrentSubSessionsPerCaller',
    serve.maxConcurrentSubSessionsPerCaller,
  );
  const maxConcurrentTotal = asCap(
    'maxConcurrentSubSessionsTotal',
    serve.maxConcurrentSubSessionsTotal,
  );
  return {
    ...(maxSubSessionDepth !== undefined ? { maxSubSessionDepth } : {}),
    ...(maxConcurrentPerCaller !== undefined ? { maxConcurrentPerCaller } : {}),
    ...(maxConcurrentTotal !== undefined ? { maxConcurrentTotal } : {}),
  };
}

/**
 * Reads the optional `serve.subSessionCompletionTtlHours` override. Only
 * non-negative integers (hours) are honored; anything else falls back to the
 * launcher's built-in default (0 — keep completed sub-sessions forever) with
 * a warning, same contract as the concurrency caps. `0` is a VALID value: it
 * disables auto-removal, the default. An absent key returns no override, so
 * the built-in default applies.
 */
export function subSessionCompletionTtlMsFromSettings(
  serve: {
    subSessionCompletionTtlHours?: unknown;
  },
  onWarning: (message: string) => void = writeStderrLine,
): {
  completionTtlMs?: number;
} {
  const hours = intSetting(
    'serve.subSessionCompletionTtlHours',
    serve.subSessionCompletionTtlHours,
    0,
    'expected a non-negative integer in hours (0 keeps completed sub-sessions forever)',
    onWarning,
  );
  return hours === undefined ? {} : { completionTtlMs: hours * 60 * 60_000 };
}
