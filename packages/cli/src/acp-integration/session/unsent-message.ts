/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION');

/**
 * Whether a round whose request never went out keeps its whole message: a
 * tool-result or steering round carries input already taken from the host's
 * queues, and only that message holds it.
 */
export function keepsUnsentMessageWhole(roundType: SendMessageType): boolean {
  return (
    roundType === SendMessageType.ToolResult ||
    roundType === SendMessageType.Steer
  );
}

/** What history keeps of an unsent message: all of it, or its tool results. */
export function unsentMessageToKeep(
  message: Content,
  whole: boolean,
): Content | null {
  if (whole) return message;
  const results =
    message.parts?.filter(
      (part: Part) => 'functionResponse' in part && part.functionResponse,
    ) ?? [];
  const dropped = (message.parts?.length ?? 0) - results.length;
  if (dropped > 0) {
    debugLogger.debug(
      `Dropping ${dropped} non-functionResponse part(s) from unsent ACP message after send was skipped.`,
    );
  }
  return results.length > 0 ? { ...message, parts: results } : null;
}
