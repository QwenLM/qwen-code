/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Default sub-agent nesting cap (1-based levels). */
export const DEFAULT_MAX_SUBAGENT_DEPTH = 5;
/** Ceiling for the nesting cap — catches typos the way maxToolCalls' does. */
export const MAX_SUBAGENT_DEPTH_LIMIT = 100;

/**
 * Normalizes a maxSubagentDepth value: absent or non-finite values fall back
 * to the default (NaN would silently block all nesting, Infinity — e.g.
 * JSON `1e309` — would unbound the recursion cap), and finite values floor
 * and clamp to the 1–{@link MAX_SUBAGENT_DEPTH_LIMIT} range. Values below 1
 * clamp up so the knob never disables sub-agents outright — it only bounds
 * nesting.
 *
 * Shared by the Config constructor and the resume path that restores
 * persisted launch flags, so a malformed or tampered agent sidecar cannot
 * bypass the nesting cap.
 */
export function normalizeMaxSubagentDepth(
  value: number | null | undefined,
): number {
  return value == null || !Number.isFinite(value)
    ? DEFAULT_MAX_SUBAGENT_DEPTH
    : Math.min(MAX_SUBAGENT_DEPTH_LIMIT, Math.max(1, Math.floor(value)));
}
