/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared value-to-bucket helpers for telemetry fields. */

/**
 * Buckets a prompt length. Prompt text itself is never reported (spec 6.6.8),
 * so the bucket is the only shape signal that reaches the warehouse.
 */
export function promptLengthBucket(length: number): string {
  if (length < 50) return 'xs_lt_50';
  if (length < 200) return 's_lt_200';
  if (length < 1000) return 'm_lt_1000';
  if (length < 5000) return 'l_lt_5000';
  return 'xl_gte_5000';
}
