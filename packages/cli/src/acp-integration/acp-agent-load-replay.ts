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
import { DAEMON_ACP_NDJSON_LIMITS } from '@qwen-code/acp-bridge/ndJsonStream';
import type {
  Config,
  SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
  HistoryReplayLimitError,
  validateLoadReplayEnvelope,
} from './session/history-replay-page.js';
import { HistoryReplayer } from './session/history-replayer.js';
import {
  collectInterruptedShells,
  markInterruptedShellReported,
  recordInterruptedShellNotice,
  type InterruptedShellNotice,
} from './session/interrupted-shells.js';
import type { Session } from './session/Session.js';

const debugLogger = createDebugLogger('ACP_AGENT');
// Unpaged bulk session/load envelopes (`replay.kind === 'all'`) have no page
// size and historically relied on the 64 MiB NDJSON frame ceiling
// (`DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes`). Keep only a small wrapper margin
// here; the complete response (including artifactSnapshot and config data) is
// checked against the same frame ceiling before it is returned.
export const LOAD_RESPONSE_FRAME_MARGIN_BYTES = 4 * 1024;
export const UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES =
  DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - LOAD_RESPONSE_FRAME_MARGIN_BYTES;
const RECENT_RESUME_REPLAY_LIMIT = 200;
const RESUME_REPLAY_UPDATE_MARGIN = 8;
const RESUME_REPLAY_BYTE_MARGIN = 16 * 1024;
const RESUME_RECORD_REPLAY_BYTE_MARGIN = 1024;
const RESUME_RESPONSE_FRAME_HEADROOM = 2 * 1024 * 1024;

function responseHeadroomForProjection(
  projection: SessionRestoreProjection,
): number {
  let headroom = RESUME_RESPONSE_FRAME_HEADROOM;
  const artifact = projection.runtime?.artifactSnapshot;
  if (artifact !== undefined) {
    try {
      headroom += Buffer.byteLength(JSON.stringify(artifact), 'utf8');
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  const goalRecords = projection.runtime?.goalRecords;
  if (goalRecords?.length) {
    try {
      headroom += 4 * Buffer.byteLength(JSON.stringify(goalRecords), 'utf8');
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  return headroom;
}

function goalBootstrapForProjection(
  projection: SessionRestoreProjection,
): ReturnType<typeof HistoryReplayer.v2GoalBootstrap> {
  const replayPage = projection.replay;
  const sourceUuid = replayPage?.goalRecoverySourceUuid;
  if (!replayPage || !sourceUuid) return undefined;
  if (replayPage.records.some((record) => record.uuid === sourceUuid)) {
    return undefined;
  }
  const sourceRecord = replayPage.goalBootstrapRecords?.find(
    (record) => record.uuid === sourceUuid,
  );
  if (sourceRecord?.subtype !== 'goal_state') return undefined;
  const payload =
    sourceRecord.systemPayload && typeof sourceRecord.systemPayload === 'object'
      ? (sourceRecord.systemPayload as Record<string, unknown>)
      : undefined;
  return HistoryReplayer.v2GoalBootstrap(
    payload?.['snapshot'],
    payload?.['cause'],
  );
}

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

async function buildReplayEnvelopeForSelection(
  config: Config,
  sessionId: string,
  selection:
    | { kind: 'all'; hideInheritedHistory: boolean }
    | { kind: 'recent'; limit: number; hideInheritedHistory: boolean },
  maxReplayBytes: number,
): Promise<
  { envelope: BridgeLoadReplayEnvelope; responseHeadroom: number } | undefined
> {
  try {
    const projection = await config
      .getSessionService?.()
      ?.readRestoreProjection?.(sessionId, { replay: selection });
    const replayPage = projection?.replay;
    if (!projection || !replayPage) return undefined;
    const goalBootstrap = goalBootstrapForProjection(projection);
    const replay = await collectHistoryReplayUpdates({
      sessionId,
      config,
      records: replayPage.records,
      gaps: replayPage.gaps,
      cumulativeUsage: createReplayCumulativeUsage(),
      replayState: replayPage.replay,
      ...(goalBootstrap ? { goalBootstrap } : {}),
      ...(replayPage.branchPointsByAssistantUuid
        ? {
            branchPointsByAssistantUuid: replayPage.branchPointsByAssistantUuid,
          }
        : {}),
      limits: {
        maxBytes: maxReplayBytes,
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
    validateLoadReplayEnvelope(sessionId, envelope, maxReplayBytes);
    return {
      envelope,
      responseHeadroom: responseHeadroomForProjection(projection),
    };
  } catch (error) {
    debugLogger.debug(
      `Could not size replay for recovered shells: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

async function buildReplayCapacityEnvelope(
  config: Config,
  sessionId: string,
): Promise<
  { envelope: BridgeLoadReplayEnvelope; maxBytes: number } | undefined
> {
  const full = await buildReplayEnvelopeForSelection(
    config,
    sessionId,
    { kind: 'all', hideInheritedHistory: false },
    UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES,
  );
  if (full) {
    return {
      envelope: full.envelope,
      maxBytes: UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES - full.responseHeadroom,
    };
  }
  const recent = await buildReplayEnvelopeForSelection(
    config,
    sessionId,
    {
      kind: 'recent',
      limit: RECENT_RESUME_REPLAY_LIMIT,
      hideInheritedHistory: false,
    },
    LOAD_REPLAY_MAX_BYTES,
  );
  return recent
    ? {
        envelope: recent.envelope,
        maxBytes: LOAD_REPLAY_MAX_BYTES - recent.responseHeadroom,
      }
    : undefined;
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
  const capacity = await buildReplayCapacityEnvelope(config, sessionId);
  if (!capacity) {
    for (const notice of notices) markReported.add(notice.taskId);
    return { liveNotices: notices, markReported };
  }
  const { envelope, maxBytes } = capacity;
  const byteMargin =
    RESUME_REPLAY_BYTE_MARGIN +
    notices.length * RESUME_RECORD_REPLAY_BYTE_MARGIN;
  for (const notice of notices) {
    if (
      envelope.updates.length + 1 + RESUME_REPLAY_UPDATE_MARGIN <=
        LOAD_REPLAY_MAX_UPDATES &&
      appendReplayUpdatesWithinLimits(
        sessionId,
        envelope,
        [notice.update],
        maxBytes - byteMargin,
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
