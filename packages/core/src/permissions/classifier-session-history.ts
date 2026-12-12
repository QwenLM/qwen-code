/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getCurrentAgentChat,
  isTopLevelSession,
} from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import type { EvaluateAutoModeInput } from './autoMode.js';
import { MAX_TRANSCRIPT_MESSAGES } from './classifier-transcript.js';

/**
 * What the AUTO-mode classifier reads from the session chat: the tail of its
 * history that `buildClassifierContents` keeps, and the user's trusted
 * answers. Asking the chat client for exactly that tail avoids a
 * `structuredClone` of the whole session on every non-fast-path AUTO call.
 */
export function readClassifierHistory(
  config: Pick<Config, 'getLlmClient'>,
): Pick<EvaluateAutoModeInput, 'messages' | 'trustedUserAnswers'> {
  const llmClient = config.getLlmClient?.();
  return {
    messages: llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? [],
    trustedUserAnswers: llmClient?.getTrustedUserAnswers?.() ?? [],
  };
}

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
