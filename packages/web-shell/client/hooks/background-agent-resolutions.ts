/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackgroundAgentResolution } from './useMessages.js';

/**
 * Session-keyed share of the background-agent reconciliation overlay.
 *
 * The probe that resolves agents whose tool block never flips terminal lives in
 * `useMessagesFromBlocks`, which only transcript leaves mount. Root surfaces
 * (task activity, agent inventory) must see the same overlay, otherwise a
 * probe-resolved agent keeps the task poller running for the session lifetime.
 *
 * Keyed by session because several sessions publish at once — a subagent detail
 * view mounts the probe for both the child and its parent. A single global slot
 * would let one session's publish drop another's overlay.
 */
type ResolutionMap = ReadonlyMap<string, BackgroundAgentResolution>;

// No eviction: dropping a still-active session's entry would silently restore
// the stuck task-activity flag this share exists to clear. Entries are small and
// bounded by the sessions the page actually opens.
const bySession = new Map<string, ResolutionMap>();
const listeners = new Set<() => void>();

function sameResolution(
  a: BackgroundAgentResolution,
  b: BackgroundAgentResolution,
): boolean {
  return a.status === b.status && a.durationMs === b.durationMs;
}

export function publishBackgroundAgentResolutions(
  sessionId: string,
  resolutions: ResolutionMap,
): void {
  // Compare entries, not sizes: two leaves can publish different subsets of the
  // same session, and a size check would report a change on every alternation.
  const current = bySession.get(sessionId);
  let changed = false;
  const merged = new Map(current ?? []);
  for (const [callId, resolution] of resolutions) {
    const existing = merged.get(callId);
    if (!existing || !sameResolution(existing, resolution)) {
      merged.set(callId, resolution);
      changed = true;
    }
  }
  if (!changed) return;
  bySession.set(sessionId, merged);
  for (const listener of listeners) listener();
}

export function subscribeBackgroundAgentResolutions(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBackgroundAgentResolutions(
  sessionId: string | undefined,
): ResolutionMap | undefined {
  return sessionId === undefined ? undefined : bySession.get(sessionId);
}

export function resetBackgroundAgentResolutionsForTesting(): void {
  bySession.clear();
  listeners.clear();
}
