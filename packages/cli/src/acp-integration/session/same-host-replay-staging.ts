/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { unlink } from 'node:fs/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  LOAD_REPLAY_META_KEY,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  STAGED_LOAD_REPLAY_MAX_BYTES,
  STAGED_LOAD_REPLAY_META_KEY,
  parseSameHostStagingCapability,
  writeStagedPayload,
  type SameHostStagingCapability,
} from '@qwen-code/acp-bridge/sameHostStaging';
import type {
  SessionTasksResponseWithAnchor,
  WorkflowHistoryStorageAnchor,
} from '@qwen-code/acp-bridge/workflowHistory';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkflowSnapshot } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { buildSessionTasksStatus } from './tasksSnapshot.js';

/**
 * Upper bound on tombstones shipped per tasks poll. The daemon retains at
 * most `MAX_RETAINED_SNAPSHOTS` (30) historical runs, so this leaves ample
 * headroom for deletes racing a single directory read.
 */
const MAX_REPORTED_WORKFLOW_TOMBSTONES = 64;

/**
 * Orders deletion tombstones newest-last. `Map.set` on an existing key keeps
 * its position, so a re-deleted re-run id would otherwise sit at the front
 * and fall out of the consumer's most-recent window.
 */
export function orderWorkflowTombstonesByRecency(
  seqByRunId: ReadonlyMap<string, number>,
): string[] {
  return [...seqByRunId.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([runId]) => runId);
}

export interface ParsedSessionTranscriptParams {
  sessionId: string;
  cursor?: string;
  atRecordId?: string;
  snapshot?: string;
  beforeRecordId?: string;
  direction?: 'backward';
  limit?: number;
  flushOnly: boolean;
}

export function parseSessionTranscriptParams(
  params: Record<string, unknown>,
  sessionIdPattern: RegExp,
): ParsedSessionTranscriptParams {
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const cursor = params['cursor'];
  if (cursor !== undefined && typeof cursor !== 'string') {
    throw RequestError.invalidParams(undefined, 'Invalid transcript cursor');
  }
  const atRecordId = params['atRecordId'];
  if (
    atRecordId !== undefined &&
    (typeof atRecordId !== 'string' || atRecordId.length === 0)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript turn anchor',
    );
  }
  const snapshot = params['snapshot'];
  if (
    snapshot !== undefined &&
    (typeof snapshot !== 'string' || snapshot.length === 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid transcript snapshot');
  }
  const beforeRecordId = params['beforeRecordId'];
  if (
    beforeRecordId !== undefined &&
    (typeof beforeRecordId !== 'string' || beforeRecordId.length === 0)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript record boundary',
    );
  }
  if (
    cursor !== undefined &&
    (beforeRecordId !== undefined ||
      atRecordId !== undefined ||
      snapshot !== undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript cursor and record boundary are mutually exclusive',
    );
  }
  const direction = params['direction'];
  if (direction !== undefined && direction !== 'backward') {
    throw RequestError.invalidParams(undefined, 'Invalid transcript direction');
  }
  if (cursor !== undefined && direction !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript cursor and direction are mutually exclusive',
    );
  }
  if (beforeRecordId !== undefined && direction !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript record boundary and direction are mutually exclusive',
    );
  }
  if (
    atRecordId !== undefined &&
    (beforeRecordId !== undefined ||
      direction !== undefined ||
      snapshot === undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript turn anchor requires its snapshot and no other anchor',
    );
  }
  if (
    snapshot !== undefined &&
    atRecordId === undefined &&
    beforeRecordId === undefined
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Transcript snapshot requires a record anchor',
    );
  }
  const limit = params['limit'];
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid transcript limit');
  }
  const flushOnly = params['flushOnly'];
  if (flushOnly !== undefined && typeof flushOnly !== 'boolean') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid transcript flushOnly flag',
    );
  }
  return {
    sessionId,
    ...(typeof cursor === 'string' ? { cursor } : {}),
    ...(typeof atRecordId === 'string' ? { atRecordId } : {}),
    ...(typeof snapshot === 'string' ? { snapshot } : {}),
    ...(typeof beforeRecordId === 'string' ? { beforeRecordId } : {}),
    ...(direction === 'backward' ? { direction } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
    flushOnly: flushOnly === true,
  };
}

export function resolveTrustedSameHostStaging(
  trustedParent: boolean,
  clientCapabilitiesMeta: unknown,
): SameHostStagingCapability | undefined {
  return trustedParent
    ? parseSameHostStagingCapability(clientCapabilitiesMeta)
    : undefined;
}

export async function cleanupStagedReplayFile(
  filePath: string | undefined,
): Promise<void> {
  if (!filePath) return;
  await unlink(filePath).catch(() => undefined);
}

export async function buildLoadReplayMetaWithStaging(
  envelope: BridgeLoadReplayEnvelope,
  staging: SameHostStagingCapability | undefined,
  logger?: { debug(message: string): void },
): Promise<{ meta: Record<string, unknown>; stagedFilePath?: string }> {
  if (staging) {
    const serialized = JSON.stringify(envelope);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (
      serializedBytes >= staging.thresholdBytes &&
      serializedBytes <= STAGED_LOAD_REPLAY_MAX_BYTES
    ) {
      try {
        const { ref, filePath } = await writeStagedPayload(
          staging.dir,
          serialized,
          'json',
        );
        return {
          meta: { [STAGED_LOAD_REPLAY_META_KEY]: ref },
          stagedFilePath: filePath,
        };
      } catch (error) {
        logger?.debug(
          `Same-host loadReplay staging failed; falling back to inline envelope: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
  return { meta: { [LOAD_REPLAY_META_KEY]: envelope } };
}

export function resolveWorkflowHistoryStorageAnchor(
  config: Config,
): WorkflowHistoryStorageAnchor {
  const actualRunsDir = config.storage?.getWorkflowRunsDir?.();
  const targetDir = config.getTargetDir?.();
  if (!actualRunsDir || !targetDir) return 'workspace';
  const effectiveRunsDir = new Storage(
    targetDir,
    config.getSessionRuntimeBaseDir?.(),
  ).getWorkflowRunsDir();
  return actualRunsDir === effectiveRunsDir ? 'effective' : 'workspace';
}

export async function buildSessionTasksStatusForAgent(options: {
  sessionId: string;
  config: Config;
  includeWorkflows: boolean;
  includeWorkflowHistory: boolean;
  includeMonitorEvents?: boolean;
  recoverInterruptedWorkflows: () => Promise<void>;
  refreshWorkflowHistory: () => Promise<readonly WorkflowSnapshot[]>;
  getUnpersistedWorkflowHistory: () => readonly WorkflowSnapshot[];
  getDeletedWorkflowRunIds?: () => readonly string[];
}): Promise<SessionTasksResponseWithAnchor> {
  const {
    sessionId,
    config,
    includeWorkflows,
    includeWorkflowHistory,
    includeMonitorEvents,
    recoverInterruptedWorkflows,
    refreshWorkflowHistory,
    getUnpersistedWorkflowHistory,
    getDeletedWorkflowRunIds,
  } = options;
  if (includeWorkflows) await recoverInterruptedWorkflows();
  const workflowHistory = includeWorkflows
    ? includeWorkflowHistory
      ? await refreshWorkflowHistory()
      : getUnpersistedWorkflowHistory()
    : [];
  const status = buildSessionTasksStatus(
    sessionId,
    config,
    Date.now(),
    workflowHistory,
    { includeWorkflows, includeMonitorEvents },
  );
  if (includeWorkflows && !includeWorkflowHistory) {
    const deletedWorkflowRunIds = getDeletedWorkflowRunIds?.() ?? [];
    // Tombstones only cover the race between the daemon's directory read and
    // a concurrent delete; the session keeps every id it ever deleted, so
    // emitting all of them would grow this ~4s poll without bound. Older
    // deletions are already absent from disk, which the daemon re-reads
    // whenever the directory signature changes.
    const recentTombstones =
      deletedWorkflowRunIds.length > MAX_REPORTED_WORKFLOW_TOMBSTONES
        ? deletedWorkflowRunIds.slice(-MAX_REPORTED_WORKFLOW_TOMBSTONES)
        : deletedWorkflowRunIds;
    return {
      ...status,
      workflowHistoryAnchor: resolveWorkflowHistoryStorageAnchor(config),
      ...(recentTombstones.length > 0
        ? { deletedWorkflowRunIds: [...recentTombstones] }
        : {}),
    };
  }
  return status;
}
