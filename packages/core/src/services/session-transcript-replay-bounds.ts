/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from './chatRecordingService.js';

// User-role records the turn loop persists mid-turn. Replay renders them
// as inline messages, not turn boundaries (see projectUserRecord in
// transcript-replay), so turn alignment and page starts must pass over
// them. realtime_message is deliberately absent: a realtime user record is
// a genuine user turn start even though it is not a page start (see
// isReplayPageStart).
const REPLAY_MID_TURN_USER_SUBTYPES: ReadonlySet<string> = new Set([
  'goal_runtime',
  'notification',
  'cron',
  'mid_turn_user_message',
  // Session multi-agent records render inline and never open a turn.
  'agent_mention',
  'agent_message',
] satisfies ReadonlyArray<NonNullable<ChatRecord['subtype']>>);

export function isReplayTurnStartType(
  type: ChatRecord['type'] | undefined,
  subtype: string | undefined,
): boolean {
  return (
    type === 'user' &&
    (subtype === undefined || !REPLAY_MID_TURN_USER_SUBTYPES.has(subtype))
  );
}

export function findBoundaryAtOrBefore<T>(
  items: ArrayLike<T>,
  from: number,
  floor: number,
  isBoundary: (item: T) => boolean,
): number {
  let candidate = from;
  while (candidate > floor && !isBoundary(items[candidate]!)) {
    candidate--;
  }
  return candidate;
}
