/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
  HistoryReplayLimitError,
  validateLoadReplayEnvelope,
} from './session/history-replay-page.js';
import {
  collectInterruptedShells,
  markInterruptedShellReported,
  recordInterruptedShellNotice,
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

async function buildReplayCapacityEnvelope(
  config: Config,
  sessionId: string,
): Promise<BridgeLoadReplayEnvelope | undefined> {
  try {
    const records = await config
      .getChatRecordingService?.()
      ?.readActiveTranscriptChain?.();
    if (!records) return undefined;
    const replay = await collectHistoryReplayUpdates({
      sessionId,
      config,
      records: [...records],
      gaps: [],
      cumulativeUsage: createReplayCumulativeUsage(),
      limits: {
        maxBytes: LOAD_REPLAY_MAX_BYTES,
        maxUpdates: LOAD_REPLAY_MAX_UPDATES,
      },
      finalizeDangling: true,
      logger: debugLogger,
    });
    if (replay.replayError !== undefined) return undefined;
    const envelope: BridgeLoadReplayEnvelope = {
      v: LOAD_REPLAY_VERSION,
      updates: replay.updates,
    };
    validateLoadReplayEnvelope(sessionId, envelope, LOAD_REPLAY_MAX_BYTES);
    return envelope;
  } catch (error) {
    debugLogger.debug(
      `Could not size replay for recovered shells: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

async function stageResumedShellNotices(
  config: Config,
  sessionId: string,
): Promise<{
  liveNotices: InterruptedShellNotice[];
  markReported: Set<string>;
}> {
  const notices = await collectInterruptedShells(config);
  const markReported = new Set<string>();
  if (notices.length === 0) return { liveNotices: [], markReported };
  const envelope = await buildReplayCapacityEnvelope(config, sessionId);
  if (!envelope) {
    for (const notice of notices) markReported.add(notice.taskId);
    return { liveNotices: notices, markReported };
  }
  for (const notice of notices) {
    if (
      appendReplayUpdatesWithinLimits(
        sessionId,
        envelope,
        [notice.update],
        LOAD_REPLAY_MAX_BYTES,
      )
    ) {
      recordInterruptedShellNotice(config, notice);
    } else {
      markReported.add(notice.taskId);
    }
  }
  return { liveNotices: notices, markReported };
}

async function deliverLiveShellNotices(
  config: Config,
  session: Session,
  liveNotices: InterruptedShellNotice[],
  markAllReported: boolean,
  markReported?: Set<string>,
): Promise<void> {
  for (const notice of liveNotices) {
    try {
      await session.sendUpdate(notice.update);
      if (markAllReported || markReported?.has(notice.taskId)) {
        await markInterruptedShellReported(config, notice.taskId);
      }
    } catch (error) {
      debugLogger.debug(
        `Failed to publish recovered shell interruption: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

export async function restoreBackgroundAgentsOnResume(
  config: Config,
  session: Session,
  recoveredShells?: RecoveredShellNotices,
): Promise<void> {
  if (recoveredShells) {
    await deliverLiveShellNotices(
      config,
      session,
      recoveredShells.liveNotices,
      true,
    );
  } else {
    const resumed = await stageResumedShellNotices(
      config,
      config.getSessionId(),
    );
    await deliverLiveShellNotices(
      config,
      session,
      resumed.liveNotices,
      false,
      resumed.markReported,
    );
  }
  await config.loadPausedBackgroundAgents(config.getSessionId());
  session.pendingRecoveredAgentsNotice =
    config.consumePendingRecoveredAgentsNotice();
}
