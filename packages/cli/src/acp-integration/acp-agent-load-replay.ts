/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  LOAD_REPLAY_MAX_BYTES,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  HistoryReplayLimitError,
  validateLoadReplayEnvelope,
} from './session/history-replay-page.js';
import {
  reportInterruptedShells,
  type InterruptedShellNotice,
} from './session/interrupted-shells.js';
import type { Session } from './session/Session.js';

const debugLogger = createDebugLogger('ACP_AGENT');

/**
 * Append updates a load publishes after its replayed page, unless that would
 * take the page over the limits it was cut to. Returns whether they were
 * appended: a page already at a limit ships without them rather than failing
 * the load, and the caller delivers them another way.
 */
export function appendReplayUpdatesWithinLimits(
  sessionId: string,
  envelope: BridgeLoadReplayEnvelope,
  updates: readonly SessionUpdate[],
  maxBytes: number = LOAD_REPLAY_MAX_BYTES,
): boolean {
  if (updates.length === 0) return true;
  const withUpdates = {
    ...envelope,
    updates: [...envelope.updates, ...updates],
  };
  try {
    validateLoadReplayEnvelope(sessionId, withUpdates, maxBytes);
  } catch (error) {
    if (!(error instanceof HistoryReplayLimitError)) throw error;
    debugLogger.debug(
      `Kept ${updates.length} replay update(s) off a full replay page: ${error.message}`,
    );
    return false;
  }
  envelope.updates = withUpdates.updates;
  return true;
}

export interface RecoveredShellNotices {
  interruptedShells: InterruptedShellNotice[];
  deliveredInReplay: boolean;
}

export async function restoreBackgroundAgentsOnResume(
  config: Config,
  session: Session,
  recoveredShells?: RecoveredShellNotices,
): Promise<void> {
  if (recoveredShells) {
    if (!recoveredShells.deliveredInReplay) {
      for (const notice of recoveredShells.interruptedShells) {
        try {
          await session.sendUpdate(notice.update);
        } catch (error) {
          debugLogger.debug(
            `Failed to publish recovered shell interruption: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  } else {
    await reportInterruptedShells(config, session);
  }
  await config.loadPausedBackgroundAgents(config.getSessionId());
  session.pendingRecoveredAgentsNotice =
    config.consumePendingRecoveredAgentsNotice();
}
