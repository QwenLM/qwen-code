/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Terminal } from './query-event.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';

export function mapTerminalToBusinessState(
  reason: Terminal['reason'],
): 'complete' | 'error' | 'abort' {
  if (reason === 'abort' || reason === 'repeated_tool_call_denied') {
    return 'abort';
  }
  if (reason === 'error') return 'error';
  return 'complete';
}

export function getUsageTokenCount(
  usage: NonNullableUsage,
  key: keyof NonNullableUsage,
): number {
  const value = usage[key];
  return typeof value === 'number' ? value : 0;
}

/**
 * Use positive flat cache-write usage first, otherwise sum the TTL breakdown.
 * Counting both representations would double-count providers that fill both.
 */
export function getCacheWriteTokens(usage: NonNullableUsage): number {
  const flat = getUsageTokenCount(usage, 'cache_creation_input_tokens');
  if (flat > 0) return flat;
  const breakdown = usage.cache_creation;
  if (!breakdown) return 0;
  const ephemeral1h =
    typeof breakdown.ephemeral_1h_input_tokens === 'number'
      ? breakdown.ephemeral_1h_input_tokens
      : 0;
  const ephemeral5m =
    typeof breakdown.ephemeral_5m_input_tokens === 'number'
      ? breakdown.ephemeral_5m_input_tokens
      : 0;
  return ephemeral1h + ephemeral5m;
}
