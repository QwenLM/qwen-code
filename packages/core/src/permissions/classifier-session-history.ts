/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getCurrentAgentChat,
  isTopLevelSession,
} from '../agents/runtime/agent-context.js';

/**
 * The pending call's ID when the classifier history can hold that call, else
 * `undefined`. The history is read from the session chat, and call IDs are
 * unique only within one chat: a sub-agent's call lives in its own chat, so
 * its ID could only match an unrelated, finished call of the session.
 */
export function callIdInSessionHistory(callId: string): string | undefined {
  const issuedBySessionChat =
    isTopLevelSession() && getCurrentAgentChat() === undefined;
  return issuedBySessionChat ? callId : undefined;
}
