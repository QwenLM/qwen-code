/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '../services/chatRecordingService.js';

/**
 * Records that open a prompt turn. Kept in `utils/` so transcript rewriting can
 * share the exact boundary rule the turn-state accumulator uses.
 */
export function isSessionTurnBoundaryRecord(
  record: Pick<ChatRecord, 'type' | 'subtype'>,
): boolean {
  return (
    record.type === 'user' &&
    record.subtype !== 'goal_runtime' &&
    record.subtype !== 'notification' &&
    record.subtype !== 'cron' &&
    record.subtype !== 'mid_turn_user_message' &&
    record.subtype !== 'realtime_message' &&
    record.subtype !== 'agent_mention' &&
    record.subtype !== 'agent_message'
  );
}
