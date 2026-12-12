/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { ChatRecord } from './chatRecordingService.js';

const timestampSchema = z.string().datetime({ offset: true });

export const USER_PROMPT_ALLOWED_SUBTYPES = new Set([
  'mid_turn_user_message',
  'realtime_message',
  'agent_mention',
] as const);

export function userPromptTimestamp(record: ChatRecord): string | undefined {
  if (
    record.type !== 'user' ||
    record.forkedFrom !== undefined ||
    record.agentId !== undefined ||
    record.isSidechain === true ||
    (record.provenance !== undefined && record.provenance !== 'real_user') ||
    (record.subtype !== undefined &&
      !USER_PROMPT_ALLOWED_SUBTYPES.has(
        record.subtype as
          | 'mid_turn_user_message'
          | 'realtime_message'
          | 'agent_mention',
      )) ||
    !timestampSchema.safeParse(record.timestamp).success
  ) {
    return undefined;
  }
  const timestamp = Date.parse(record.timestamp);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}
