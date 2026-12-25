/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_VERSION,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  HistoryReplayLimitError,
  validateLoadReplayEnvelope,
} from './session/history-replay-page.js';
import {
  collectInterruptedShells,
  markInterruptedShellReported,
  recordInterruptedShellNotice,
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

export async function appendRecoveredShellsToReplay(
  config: Config,
  sessionId: string,
  replayEnvelope: BridgeLoadReplayEnvelope | undefined,
  maxReplayBytes: number,
): Promise<{
  replayEnvelope: BridgeLoadReplayEnvelope | undefined;
  liveNotices: InterruptedShellNotice[];
}> {
  const notices = await collectInterruptedShells(config);
  if (notices.length === 0) {
    return { replayEnvelope, liveNotices: [] };
  }
  let envelope = replayEnvelope;
  const liveNotices: InterruptedShellNotice[] = [];
  for (const notice of notices) {
    const target = envelope ?? { v: LOAD_REPLAY_VERSION, updates: [] };
    if (
      appendReplayUpdatesWithinLimits(
        sessionId,
        target,
        [notice.update],
        maxReplayBytes,
      )
    ) {
      envelope = target;
      recordInterruptedShellNotice(config, notice);
    } else {
      liveNotices.push(notice);
    }
  }
  return { replayEnvelope: envelope, liveNotices };
}

export interface RecoveredShellNotices {
  liveNotices: InterruptedShellNotice[];
}

export async function restoreBackgroundAgentsOnResume(
  config: Config,
  session: Session,
  recoveredShells?: RecoveredShellNotices,
): Promise<void> {
  if (recoveredShells) {
    for (const notice of recoveredShells.liveNotices) {
      try {
        await session.sendUpdate(notice.update);
        await markInterruptedShellReported(config, notice.taskId);
      } catch (error) {
        debugLogger.debug(
          `Failed to publish recovered shell interruption: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  } else {
    await reportInterruptedShells(config, session);
  }
  await config.loadPausedBackgroundAgents(config.getSessionId());
  session.pendingRecoveredAgentsNotice =
    config.consumePendingRecoveredAgentsNotice();
}
