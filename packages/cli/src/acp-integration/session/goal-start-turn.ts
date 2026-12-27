/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { START_TURN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION');

export async function emitGoalStartTurn(
  client: AgentSideConnection,
  sessionId: string,
  turnId: string,
  formatError: (error: unknown) => string,
): Promise<void> {
  const params = { sessionId, source: 'goal', turnId };
  try {
    const result: unknown = await client.extMethod(START_TURN_METHOD, params);
    if (
      result === null ||
      typeof result !== 'object' ||
      (result as Record<string, unknown>)['accepted'] !== false
    )
      return;
  } catch (error) {
    debugLogger.debug(
      `Goal start-turn extMethod dropped: ${formatError(error)}`,
    );
  }
  // Legacy bridges reject the request form; keep the notification fallback for them.
  try {
    await client.extNotification(START_TURN_METHOD, params);
  } catch (error) {
    debugLogger.debug(
      `Goal start-turn extNotification dropped: ${formatError(error)}`,
    );
  }
}
