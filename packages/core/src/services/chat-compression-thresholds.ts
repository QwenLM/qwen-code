/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hard cap on compression generation. The cold path asks providers to omit
 * returned thoughts. The cache-sharing path preserves Anthropic's
 * cache-sensitive thinking setting and makes the same returned-thought request
 * for Google GenAI. On Google this does not disable thinking or prevent its
 * tokens from sharing the output budget. Mirrors claude-code's
 * MAX_OUTPUT_TOKENS_FOR_SUMMARY (autoCompact.ts:30), which is based on p99.99
 * of real compaction outputs.
 */
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000;

/**
 * Default proportional auto-compaction threshold — the preferred trigger and an
 * upper bound on how high it can sit. See computeThresholds for how it combines
 * with the absolute ceiling (it governs large windows; the ceiling governs
 * smaller ones).
 */
export const DEFAULT_PCT = 0.85;

/**
 * Token budget reserved from the window for compression output. Matches
 * COMPACT_MAX_OUTPUT_TOKENS, the hard provider output ceiling for both
 * compression request shapes.
 */
export const SUMMARY_RESERVE = COMPACT_MAX_OUTPUT_TOKENS; // 20_000

/**
 * Distance between auto threshold and effectiveWindow. Matches claude-code's
 * AUTOCOMPACT_BUFFER_TOKENS (autoCompact.ts:62) — empirically chosen to leave
 * headroom for the compaction sideQuery round-trip plus a few user-message
 * turns before the window saturates.
 */
export const AUTOCOMPACT_BUFFER = 13_000;

/**
 * Distance between warn threshold and auto threshold. Matches claude-code's
 * WARNING_THRESHOLD_BUFFER_TOKENS (autoCompact.ts:63) — sized so the warn
 * tier fires a couple of turns before auto-compaction in practice.
 */
export const WARN_BUFFER = 20_000;

/** Distance between hard threshold and effectiveWindow (matches claude-code's MANUAL_COMPACT_BUFFER). */
export const HARD_BUFFER = 3_000;

export interface CompactionThresholds {
  /** Token count at which UI warn tier triggers. */
  readonly warn: number;
  /** Token count at which auto-compaction triggers. */
  readonly auto: number;
  /** Token count at which auto-compaction is force-triggered (bypasses the consecutive-failure breaker). */
  readonly hard: number;
  /** Window minus SUMMARY_RESERVE; the budget available for input + summary. */
  readonly effectiveWindow: number;
}

/**
 * Compute the three-tier threshold ladder for a given context window.
 *
 * The absolute term (effectiveWindow - AUTOCOMPACT_BUFFER) is a *ceiling* —
 * "compact by here, or the summarization side-query has no room to run" — so
 * it is combined with the proportional preference via `min`, not `max`:
 *   windowAuto = absoluteCeiling > 0 ? min(pct * window, absoluteCeiling) : pct * window
 *   auto = min(windowAuto, tokenLimit)
 *   warn = max(0, auto - WARN_BUFFER)
 *   hard = min(window, max(effectiveWindow - HARD_BUFFER, windowAuto + HARD_BUFFER))
 *
 * So large windows compact at ~pct (never crowding the ceiling), smaller
 * windows (e.g. 64K) compact at effectiveWindow - AUTOCOMPACT_BUFFER (leaving
 * room for the summarization request), and a pathological window that is
 * too small for even the ceiling (≤ SUMMARY_RESERVE + AUTOCOMPACT_BUFFER) falls
 * back to pct * window instead of going negative. `tokenLimit` is an optional
 * cap on the `auto` (and derived `warn`) tiers (e.g. `config.autoCompactTokenLimit`);
 * `hard` is always computed from the window alone. When omitted, `tokenLimit`
 * defaults to Infinity and `pct` defaults to DEFAULT_PCT.
 *
 * Pure function — no I/O, no shared state — safe to call repeatedly.
 */
export function computeThresholds(
  window: number,
  pct?: number,
  tokenLimit = Infinity,
): CompactionThresholds {
  const effectivePct = Math.min(
    1,
    Math.max(0, pct !== undefined && Number.isFinite(pct) ? pct : DEFAULT_PCT),
  );
  // Clamp to 0 for tiny windows (window < SUMMARY_RESERVE) so the surfaced
  // value in `/context` stays meaningful.
  const effectiveWindow = Math.max(0, window - SUMMARY_RESERVE);

  // The absolute term is a ceiling: compact before the prompt leaves too little
  // room for the summarization side-query (which needs up to SUMMARY_RESERVE of
  // output). Combine it with the proportional preference via `min`. When the
  // window is so small the ceiling is non-positive, fall back to the
  // proportional value as a floor so the trigger stays usable.
  const proportional = effectivePct * window;
  const absoluteCeiling = effectiveWindow - AUTOCOMPACT_BUFFER;
  const windowAuto =
    absoluteCeiling > 0
      ? Math.min(proportional, absoluteCeiling)
      : proportional;
  const auto = Math.min(windowAuto, tokenLimit);

  // Warn fires WARN_BUFFER below auto (claude-code positions its warning tier
  // the same way, relative to the auto threshold).
  const warn = Math.max(0, auto - WARN_BUFFER);

  // hard is the last-ditch force-compaction point: the window edge (hardEdge),
  // but never below windowAuto + HARD_BUFFER so it stays a distinct tier above auto on
  // degenerate small windows (where auto is the proportional floor and can
  // exceed hardEdge). Clamp to the window so hard never exceeds the actual limit.
  const hardEdge = effectiveWindow - HARD_BUFFER;
  const hard = Math.min(window, Math.max(hardEdge, windowAuto + HARD_BUFFER));

  return { warn, auto, hard, effectiveWindow };
}
