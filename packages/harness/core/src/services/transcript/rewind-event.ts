/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ConversationRewindOutcome } from './conversation-rewind.js';

export function buildConversationRewindAttributes(
  outcome: ConversationRewindOutcome,
): Record<string, unknown> {
  const { preMessageCount, postMessageCount } = outcome;
  return {
    rewind_id: outcome.rewindId,
    target_message_id: outcome.targetMessageId,
    target_task_id: outcome.targetTaskId,
    pre_message_count: preMessageCount,
    post_message_count: postMessageCount,
    outcome: outcome.outcome,
    error_code: outcome.errorCode,
    ...(preMessageCount !== undefined && postMessageCount !== undefined
      ? { messages_removed: Math.max(0, preMessageCount - postMessageCount) }
      : {}),
  };
}
