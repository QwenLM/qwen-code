/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CHANNEL_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { writeStderrLineSafe } from '../support/utils/stdioHelpers.js';
import type { HostedSession } from './session-state.js';

export async function planHostedChannelReply(
  session: HostedSession,
  turnId: string,
): Promise<void> {
  const channels = session.channels;
  const authority = session.managed.authority;
  if (
    !channels ||
    authority.committedEvent(`${turnId}:accepted`)?.payload['source'] !==
      CHANNEL_INPUT_SOURCE
  )
    return;

  const retries = (session.replyPlanRetries ??= new Map());
  const plan = async (delayMs: number): Promise<void> => {
    if (authority.writesStopped || retries.has(turnId)) return;
    try {
      await channels.planReply(turnId);
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted channel reply of turn ${turnId} could not be planned: ${String(cause)}`,
      );
      // Reopening a sealed Session reconciles any reply that is still owed.
      if (authority.writesStopped || retries.has(turnId)) return;
      const timer = setTimeout(() => {
        retries.delete(turnId);
        void plan(Math.min(delayMs * 2, 60_000));
      }, delayMs);
      timer.unref();
      retries.set(turnId, timer);
    }
  };
  await plan(1_000);
}
