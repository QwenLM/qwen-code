/**
 * @license
 * Copyright 2026 Qwen Team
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
import {
  SessionTranscriptPageTooLargeError,
  SessionTranscriptTooLargeError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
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
import { deferInterruptedShellReported } from './session/recovered-shell-reports.js';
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
const RECENT_REPLAY_LIMIT = 200;
const REPLAY_BYTE_MARGIN = 16 * 1024;
const RECORD_REPLAY_BYTE_MARGIN = 1024;
const RESPONSE_FRAME_HEADROOM = 2 * 1024 * 1024;

function responseHeadroomForProjection(
  projection: SessionRestoreProjection,
): number {
  let headroom = RESPONSE_FRAME_HEADROOM;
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
  hideInheritedHistory = false,
  deferReported = false,
): Promise<{
  replayEnvelope: BridgeLoadReplayEnvelope | undefined;
  liveNotices: InterruptedShellNotice[];
}> {
  const notices = await collectInterruptedShells(config);
  if (notices.length === 0) {
    return { replayEnvelope, liveNotices: [] };
  }
  // A small visible page can hide a full, still loadable transcript.
  const liveOnly =
    replayEnvelope?.hasMore || replayEnvelope?.partial || hideInheritedHistory
      ? await liveOnlyShellIds(config, sessionId, notices)
      : new Set<string>();
  let envelope = replayEnvelope;
  const liveNotices: InterruptedShellNotice[] = [];
  for (const notice of notices) {
    const target = envelope ?? { v: LOAD_REPLAY_VERSION, updates: [] };
    if (
      !liveOnly.has(notice.taskId) &&
      appendReplayUpdatesWithinLimits(
        sessionId,
        target,
        [notice.update],
        maxReplayBytes - notices.length * RECORD_REPLAY_BYTE_MARGIN,
      )
    ) {
      envelope = target;
      recordInterruptedShellNotice(config, notice);
      if (deferReported) {
        deferInterruptedShellReported(config, notice.taskId);
      }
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
  | {
      envelope: BridgeLoadReplayEnvelope;
      maxBytes: number;
      hasInheritedHistory: boolean;
    }
  | undefined
> {
  // If the reader rejects the full projection, a shorter hidden view may still fit.
  let hasInheritedHistory = true;
  try {
    const projection = await config
      .getSessionService?.()
      ?.readRestoreProjection?.(sessionId, { replay: selection });
    const replayPage = projection?.replay;
    if (!projection || !replayPage) return undefined;
    hasInheritedHistory = replayPage.records.some(
      (record) => record.forkedFrom !== undefined,
    );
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
      maxBytes: maxReplayBytes - responseHeadroomForProjection(projection),
      hasInheritedHistory,
    };
  } catch (error) {
    if (
      selection.kind === 'all' &&
      (error instanceof HistoryReplayLimitError ||
        error instanceof SessionTranscriptPageTooLargeError ||
        error instanceof SessionTranscriptTooLargeError)
    ) {
      // Only fall back if the full history already exceeded a limit.
      const recent = await buildReplayEnvelopeForSelection(
        config,
        sessionId,
        {
          kind: 'recent',
          limit: RECENT_REPLAY_LIMIT,
          hideInheritedHistory: selection.hideInheritedHistory,
        },
        LOAD_REPLAY_MAX_BYTES,
      );
      return recent && { ...recent, hasInheritedHistory };
    }
    debugLogger.debug(
      `Could not size replay for recovered shells: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

async function liveOnlyShellIds(
  config: Config,
  sessionId: string,
  notices: InterruptedShellNotice[],
): Promise<Set<string>> {
  const liveOnly = new Set<string>();
  if (notices.length === 0) return liveOnly;
  const byteMargin =
    REPLAY_BYTE_MARGIN + notices.length * RECORD_REPLAY_BYTE_MARGIN;
  // A later load can switch views even after an unfiltered load or resume.
  for (const hideInheritedHistory of [false, true]) {
    const capacity = await buildReplayEnvelopeForSelection(
      config,
      sessionId,
      { kind: 'all', hideInheritedHistory },
      UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES,
    );
    if (!capacity) return new Set(notices.map((notice) => notice.taskId));
    for (const notice of notices) {
      if (liveOnly.has(notice.taskId)) continue;
      if (
        !appendReplayUpdatesWithinLimits(
          sessionId,
          capacity.envelope,
          [notice.update],
          capacity.maxBytes - byteMargin,
        )
      ) {
        liveOnly.add(notice.taskId);
      }
    }
    if (!capacity.hasInheritedHistory || liveOnly.size === notices.length)
      break;
  }
  return liveOnly;
}

async function deliverLiveShellNotices(
  config: Config,
  session: Session,
  liveNotices: InterruptedShellNotice[],
  markAllReported: boolean,
  markReported?: Set<string>,
  deferReported = false,
): Promise<void> {
  for (const notice of liveNotices) {
    try {
      await session.sendUpdate(notice.update);
      if (markAllReported || markReported?.has(notice.taskId)) {
        if (deferReported) {
          deferInterruptedShellReported(config, notice.taskId);
        } else {
          await markInterruptedShellReported(config, notice.taskId);
        }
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
  options?: { deferReported?: boolean },
): Promise<void> {
  const deferReported = options?.deferReported === true;
  if (recoveredShells) {
    await deliverLiveShellNotices(
      config,
      session,
      recoveredShells.liveNotices,
      true,
      undefined,
      deferReported,
    );
  } else {
    const notices = await collectInterruptedShells(config);
    const liveOnly = await liveOnlyShellIds(
      config,
      config.getSessionId(),
      notices,
    );
    for (const notice of notices) {
      if (!liveOnly.has(notice.taskId)) {
        recordInterruptedShellNotice(config, notice);
      }
    }
    await deliverLiveShellNotices(
      config,
      session,
      notices,
      false,
      liveOnly,
      deferReported,
    );
  }
  await config.loadPausedBackgroundAgents(config.getSessionId());
  session.pendingRecoveredAgentsNotice =
    config.consumePendingRecoveredAgentsNotice();
}
