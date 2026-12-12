/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Picks the later of a live and a persisted activity timestamp. The two have
 * different authorities — the live value is the bridge's running-turn terminal
 * watermark, the persisted value is the transcript's mtime — and the recorder
 * writes asynchronously, so an mtime can land a few milliseconds after the
 * terminal that produced the live value. Preferring either source blindly would
 * move the row backward in activity order. An absent or unparseable candidate
 * never displaces a valid one; when neither parses, the live candidate passes
 * through so an unparseable value is reported rather than invented.
 *
 * Every surface that reports a session's recency shares this rule, so a session
 * that is both live and persisted cannot report contradictory recency depending
 * on which route the client asked.
 */
export function laterActivityTimestamp(
  live: string | undefined,
  persisted: string | undefined,
): string | undefined {
  const liveTime = live === undefined ? Number.NaN : Date.parse(live);
  const persistedTime =
    persisted === undefined ? Number.NaN : Date.parse(persisted);
  const liveValid = Number.isFinite(liveTime);
  const persistedValid = Number.isFinite(persistedTime);
  if (liveValid && persistedValid) {
    return liveTime >= persistedTime ? live : persisted;
  }
  if (liveValid) return live;
  if (persistedValid) return persisted;
  return live ?? persisted;
}

/**
 * Picks the earlier of a live and a persisted creation timestamp. The persisted
 * value is the transcript's first record, which a session created but never
 * prompted does not have yet: its first turn writes that record later than the
 * bridge registered the session. Preferring the persisted value alone would
 * move the creation anchor forward on the first prompt and reorder a
 * creation-sorted list. An absent or unparseable live value never displaces the
 * stored anchor; when neither parses, the stored value passes through so bad
 * data is reported rather than invented.
 */
export function earlierCreationTimestamp(
  live: string | undefined,
  persisted: string,
): string {
  if (live === undefined) return persisted;
  const liveTime = Date.parse(live);
  if (!Number.isFinite(liveTime)) return persisted;
  const persistedTime = Date.parse(persisted);
  if (!Number.isFinite(persistedTime)) return live;
  return liveTime <= persistedTime ? live : persisted;
}
