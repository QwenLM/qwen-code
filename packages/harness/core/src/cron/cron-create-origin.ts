/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-local state that connects the three scheduled-task events.
 *
 * Design: `docs/design/scheduled-task-telemetry.md` §4.3, §5.3 and §7.1.
 *
 * What is left here is the **`/loop` origin marker** — `/loop` fixed mode works
 * by asking the model to call CronCreate, so the call stack cannot distinguish it
 * from the model deciding to schedule something on its own. Keyed by session id,
 * because its writer is handed a session id and not a `Config`.
 *
 * This module must not import from `../cron/` — the cron modules import it.
 */

import type { CronCreateSource } from './cron-event.js';

interface CronCreateOriginMarker {
  source: CronCreateSource;
  markedAt: number;
}

const createOriginMarkers = new Map<string, CronCreateOriginMarker>();

/**
 * `/loop` instructs the model to call the scheduling tool in the same turn, so
 * a short window is enough. Long enough to survive a slow turn, short enough
 * that an unrelated later call is not mislabelled.
 */
const CREATE_ORIGIN_TTL_MS = 10 * 60 * 1000;

/**
 * Marks that a scheduling tool call in the near future came from `/loop`.
 *
 * Keyed by session because the two ends of this handshake know different things.
 * The writer is a `/loop` skill body, which is handed its session id but not its
 * `Config`; the reader is the CronCreate tool, which has both. A single shared
 * slot therefore let session A's `/loop` label sit until session B's unrelated
 * CronCreate consumed it — mislabelling B's task as command-driven and losing
 * A's attribution entirely, two wrong rows from one race.
 */
export function markCronCreateOrigin(
  sessionId: string,
  source: CronCreateSource,
  now: number = Date.now(),
): void {
  // A session that marks and never goes on to schedule would otherwise leave its
  // entry behind for the life of the process.
  for (const [key, marker] of createOriginMarkers) {
    if (now - marker.markedAt > CREATE_ORIGIN_TTL_MS) {
      createOriginMarkers.delete(key);
    }
  }
  createOriginMarkers.set(sessionId, { source, markedAt: now });
}

/**
 * Reads and clears this session's origin marker. Single-use: a `/loop` invocation
 * asks for one schedule, so a second CronCreate in the same window is the model
 * acting on its own and must not inherit the label.
 */
export function consumeCronCreateOrigin(
  sessionId: string,
  now: number = Date.now(),
): CronCreateSource {
  const marker = createOriginMarkers.get(sessionId);
  createOriginMarkers.delete(sessionId);
  if (!marker) return 'agent_tool';
  if (now - marker.markedAt > CREATE_ORIGIN_TTL_MS) return 'agent_tool';
  return marker.source;
}

/** Test-only. Clears every piece of process-local state in this module. */
export function resetCronRunTrackerForTest(): void {
  createOriginMarkers.clear();
}
