/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  ClientCapabilities,
} from '@agentclientprotocol/sdk';
import type { GoalTurnStart } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { START_TURN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { GOAL_TURN_FENCE_TIMEOUT_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { notifyDaemon, requestDaemon } from '../child-protocol.js';

const debugLogger = createDebugLogger('SESSION');
// Default bridge fence is 11 s; wait 2 s past it before falling back.
const DEFAULT_GOAL_START_TURN_TIMEOUT_MS = 13_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function goalStartTurnTimeoutMs(
  clientCapabilities?: ClientCapabilities,
): number {
  const advertised =
    clientCapabilities?._meta?.[GOAL_TURN_FENCE_TIMEOUT_META_KEY];
  if (
    typeof advertised === 'number' &&
    Number.isSafeInteger(advertised) &&
    advertised > 0
  ) {
    return Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(DEFAULT_GOAL_START_TURN_TIMEOUT_MS, advertised + 1_000),
    );
  }
  return DEFAULT_GOAL_START_TURN_TIMEOUT_MS;
}

export async function emitGoalStartTurn(
  client: AgentSideConnection,
  sessionId: string,
  turnId: string,
  formatError: (error: unknown) => string,
  clientCapabilities?: ClientCapabilities,
): Promise<void> {
  const params: GoalTurnStart = { sessionId, source: 'goal', turnId };
  const timeoutMs = goalStartTurnTimeoutMs(clientCapabilities);
  const timedOut = Symbol('goal-start-turn-timeout');
  let timer: NodeJS.Timeout | undefined;
  try {
    const result: unknown = await Promise.race([
      requestDaemon(client, START_TURN_METHOD, params),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (
      result !== timedOut &&
      (result === null ||
        typeof result !== 'object' ||
        (result as Record<string, unknown>)['accepted'] !== false)
    )
      return;
  } catch (error) {
    debugLogger.debug(
      `Goal start-turn extMethod dropped: ${formatError(error)}`,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
  // Legacy bridges reject the request form; the notification also keeps the Goal alive if the fence bound expires.
  try {
    await notifyDaemon(client, START_TURN_METHOD, params);
  } catch (error) {
    debugLogger.debug(
      `Goal start-turn extNotification dropped: ${formatError(error)}`,
    );
  }
}
