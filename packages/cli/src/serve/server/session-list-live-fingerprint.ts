/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, type Hash } from 'node:crypto';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isHiddenCatalogSource } from '@qwen-code/serve/support/runtime/agent-session-source.js';
import type {
  AcpSessionBridge,
  BridgeLiveSessionSummaryVersion,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { isBridgeSessionRetirementFenced } from './session-list.js';
import type { CatalogSession } from './session-family-sort.js';

// Exhaustive over BridgeSessionSummary so adding a new public list field forces
// an explicit decision here instead of silently producing stale 304 responses.
const LIST_SUMMARY_FIELD_SET: Record<keyof BridgeSessionSummary, true> = {
  sessionId: true,
  workspaceCwd: true,
  createdAt: true,
  updatedAt: true,
  lastUserPromptAt: true,
  recencyAt: true,
  displayName: true,
  titleSource: true,
  parentSessionId: true,
  sourceType: true,
  sourceId: true,
  scheduledTaskPending: true,
  clientCount: true,
  hasActivePrompt: true,
  pendingPromptCount: true,
  activeWorkState: true,
  backgroundTurn: true,
  hasRunningBackgroundTasks: true,
  isWaitingForPermission: true,
  isWaitingForUserQuestion: true,
  pendingInteractionCount: true,
  hasTurnError: true,
  needsContinuation: true,
  turnError: true,
  retryStatus: true,
  pendingInteractions: true,
  isArchived: true,
  archivedAt: true,
  isPinned: true,
  pinnedAt: true,
  groupId: true,
  color: true,
  worktree: true,
  dependsOnSessionIds: true,
  branch: true,
  baseCommit: true,
  prs: true,
  artifactCount: true,
  artifactCountPending: true,
  goal: true,
};

const LIST_SUMMARY_FIELDS = Object.keys(LIST_SUMMARY_FIELD_SET) as Array<
  keyof BridgeSessionSummary
>;
type CatalogExtraField = Exclude<
  keyof CatalogSession,
  keyof BridgeSessionSummary
>;
const CATALOG_SUMMARY_FIELD_SET: Record<CatalogExtraField, true> = {
  groupSortAt: true,
};
const CATALOG_FIELDS: Array<keyof CatalogSession> = [
  ...LIST_SUMMARY_FIELDS,
  ...(Object.keys(CATALOG_SUMMARY_FIELD_SET) as CatalogExtraField[]),
];

export function projectListSummary(summary: CatalogSession): CatalogSession {
  return Object.fromEntries(
    CATALOG_FIELDS.filter((field) => field in summary).map((field) => [
      field,
      summary[field],
    ]),
  ) as unknown as CatalogSession;
}

interface LiveBaseHash {
  readonly baseHash: Hash;
  readonly unfencedDigest: string;
}

interface CachedLiveFingerprint extends LiveBaseHash {
  readonly generation: string;
  readonly revision: number;
  readonly workspaceMatched: boolean;
}

const MAX_CACHED_LIVE_FINGERPRINTS_PER_BRIDGE = 64;

let liveFingerprintCache = new WeakMap<
  AcpSessionBridge,
  Map<string, CachedLiveFingerprint>
>();

export function clearLiveFingerprintCache(): void {
  liveFingerprintCache = new WeakMap();
}

function serializeVisibleLiveSessions(
  rawLiveSessions: readonly BridgeSessionSummary[],
): string {
  const visible = rawLiveSessions
    .filter((session) => !isHiddenCatalogSource(session.sourceType))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map(projectListSummary);
  return JSON.stringify(visible);
}

function buildLiveBaseHash(
  rawLiveSessions: readonly BridgeSessionSummary[],
): LiveBaseHash {
  const baseHash = createHash('sha256').update(
    serializeVisibleLiveSessions(rawLiveSessions),
  );
  const unfencedDigest = baseHash.copy().digest('hex').slice(0, 24);
  return { baseHash, unfencedDigest };
}

function finalizeLiveFingerprint(
  bridge: AcpSessionBridge,
  base: LiveBaseHash,
  pageSessionIds?: readonly string[],
): string {
  const fencedIds = pageSessionIds
    ? pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
        .sort()
    : [];
  if (fencedIds.length === 0) {
    return base.unfencedDigest;
  }
  return base.baseHash
    .copy()
    .update('|f:')
    .update(fencedIds.join(','))
    .digest('hex')
    .slice(0, 24);
}

function readLiveSummaryVersion(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
): BridgeLiveSessionSummaryVersion | undefined {
  if (typeof bridge.getLiveSessionSummaryVersion !== 'function') {
    return undefined;
  }
  const version = bridge.getLiveSessionSummaryVersion(workspaceCwd);
  if (
    !version ||
    typeof version.generation !== 'string' ||
    version.generation.length === 0 ||
    typeof version.revision !== 'number' ||
    !Number.isSafeInteger(version.revision) ||
    typeof version.workspaceMatched !== 'boolean'
  ) {
    return undefined;
  }
  return version;
}

function sameLiveSummaryVersion(
  left: Pick<
    BridgeLiveSessionSummaryVersion,
    'generation' | 'revision' | 'workspaceMatched'
  >,
  right: Pick<
    BridgeLiveSessionSummaryVersion,
    'generation' | 'revision' | 'workspaceMatched'
  >,
): boolean {
  return (
    left.generation === right.generation &&
    left.revision === right.revision &&
    left.workspaceMatched === right.workspaceMatched
  );
}

export function hashLiveSessions(
  bridge: AcpSessionBridge,
  rawLiveSessions: readonly BridgeSessionSummary[] | undefined,
  mergeLive: boolean,
  liveOnly: boolean,
  archiveState: SessionArchiveState,
  pageSessionIds?: readonly string[],
): string | undefined {
  if (!liveOnly && (!mergeLive || archiveState === 'archived')) {
    if (!pageSessionIds || pageSessionIds.length === 0) return 'no-live';
    const fenced = pageSessionIds
      .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
      .sort();
    return fenced.length === 0 ? 'no-live' : `fenced:${fenced.join(',')}`;
  }
  if (rawLiveSessions === undefined) return undefined;
  const fencedIds = pageSessionIds
    ? pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
        .sort()
    : [];
  const hash = createHash('sha256');
  hash.update(serializeVisibleLiveSessions(rawLiveSessions));
  if (fencedIds.length > 0) {
    hash.update('|f:');
    hash.update(fencedIds.join(','));
  }
  return hash.digest('hex').slice(0, 24);
}

export function computeLiveFingerprint(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  mergeLive: boolean,
  liveOnly: boolean,
  archiveState: SessionArchiveState,
  pageSessionIds?: readonly string[],
): string | undefined {
  if (!liveOnly && (!mergeLive || archiveState === 'archived')) {
    return hashLiveSessions(
      bridge,
      undefined,
      mergeLive,
      liveOnly,
      archiveState,
      pageSessionIds,
    );
  }
  let versionBefore: BridgeLiveSessionSummaryVersion | undefined;
  try {
    versionBefore = readLiveSummaryVersion(bridge, workspaceCwd);
  } catch {
    return undefined;
  }
  if (versionBefore !== undefined) {
    const cacheKey = `${workspaceCwd}\0${mergeLive ? 1 : 0}\0${liveOnly ? 1 : 0}\0${archiveState}`;
    const bridgeCache = liveFingerprintCache.get(bridge);
    const cached = bridgeCache?.get(cacheKey);
    if (cached && sameLiveSummaryVersion(cached, versionBefore)) {
      return finalizeLiveFingerprint(bridge, cached, pageSessionIds);
    }
    let rawLiveSessions: readonly BridgeSessionSummary[];
    try {
      rawLiveSessions = bridge.listWorkspaceSessions(workspaceCwd);
    } catch {
      return undefined;
    }
    const computed = buildLiveBaseHash(rawLiveSessions);
    let versionAfter: BridgeLiveSessionSummaryVersion | undefined;
    try {
      versionAfter = readLiveSummaryVersion(bridge, workspaceCwd);
    } catch {
      versionAfter = undefined;
    }
    if (
      versionAfter !== undefined &&
      sameLiveSummaryVersion(versionBefore, versionAfter)
    ) {
      let targetCache = liveFingerprintCache.get(bridge);
      if (!targetCache) {
        targetCache = new Map();
        liveFingerprintCache.set(bridge, targetCache);
      }
      if (
        !targetCache.has(cacheKey) &&
        targetCache.size >= MAX_CACHED_LIVE_FINGERPRINTS_PER_BRIDGE
      ) {
        const oldestKey = targetCache.keys().next().value;
        if (oldestKey !== undefined) {
          targetCache.delete(oldestKey);
        }
      }
      targetCache.set(cacheKey, {
        generation: versionAfter.generation,
        revision: versionAfter.revision,
        workspaceMatched: versionAfter.workspaceMatched,
        baseHash: computed.baseHash,
        unfencedDigest: computed.unfencedDigest,
      });
    }
    return finalizeLiveFingerprint(bridge, computed, pageSessionIds);
  }
  let rawLiveSessions: readonly BridgeSessionSummary[];
  try {
    rawLiveSessions = bridge.listWorkspaceSessions(workspaceCwd);
  } catch {
    return undefined;
  }
  return hashLiveSessions(
    bridge,
    rawLiveSessions,
    mergeLive,
    liveOnly,
    archiveState,
    pageSessionIds,
  );
}
