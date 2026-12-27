/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { START_TURN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION');
const GOAL_START_TURN_TIMEOUT_MS = 12_000;

export async function emitGoalStartTurn(
  client: AgentSideConnection,
  sessionId: string,
  turnId: string,
  formatError: (error: unknown) => string,
): Promise<void> {
  const params = { sessionId, source: 'goal', turnId };
  const timedOut = Symbol('goal-start-turn-timeout');
  let timer: NodeJS.Timeout | undefined;
  try {
    const result: unknown = await Promise.race([
      client.extMethod(START_TURN_METHOD, params),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), GOAL_START_TURN_TIMEOUT_MS);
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
    await client.extNotification(START_TURN_METHOD, params);
  } catch (error) {
    debugLogger.debug(
      `Goal start-turn extNotification dropped: ${formatError(error)}`,
    );
  }
}
