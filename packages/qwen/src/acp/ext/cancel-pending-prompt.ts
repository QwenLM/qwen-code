/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { PROMPT_CANCEL_REASON_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { normalizeSessionId } from '../session-id.js';

export interface ActivePromptHandle {
  readonly settled: Promise<void>;
  markCancelled(cancelledAt: number, reason?: 'user'): void;
}

export interface CancelPendingPromptHost {
  isLive(sessionId: string): boolean;
  getActivePrompts(sessionId: string): readonly ActivePromptHandle[];
  cancel(sessionId: string): Promise<void>;
}

export async function handleCancelPendingPrompt(
  params: Record<string, unknown>,
  host: CancelPendingPromptHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const targeted = [...host.getActivePrompts(sessionId)];
  if (targeted.length === 0) {
    return { cancelled: false };
  }

  const meta =
    params['_meta'] && typeof params['_meta'] === 'object'
      ? (params['_meta'] as Record<string, unknown>)
      : undefined;
  const reason =
    meta?.[PROMPT_CANCEL_REASON_META_KEY] === 'user' ? 'user' : undefined;
  const cancelledAt = Date.now();
  for (const prompt of targeted) {
    prompt.markCancelled(cancelledAt, reason);
  }

  await host.cancel(sessionId);
  await Promise.all(targeted.map((prompt) => prompt.settled));
  return { cancelled: true };
}
