/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, type Hash } from 'node:crypto';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isHiddenCatalogSource } from '../support/runtime/agent-session-source.js';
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
  hasActiveSideRequest: true,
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
const EMPTY_ARRAY_FIELD = Object.freeze({});

class JsonFieldSnapshot {
  constructor(readonly json: string) {}
}

interface CachedLiveSummary {
  readonly values: unknown[];
  readonly presentCount: number;
  seenRun: number;
}

interface LiveFingerprintCacheEntry {
  readonly sessions: Map<string, CachedLiveSummary>;
  fenceKey: string;
  hash: string;
  run: number;
}

// Conditional list reads repeat for unchanged live rows. Reuse the last digest
// only after comparing every projected field and the visible membership; any
// change (or ambiguous input) falls back to a fresh hash.
let snapshotFingerprintCache = new WeakMap<
  AcpSessionBridge,
  LiveFingerprintCacheEntry
>();

function projectAndSnapshotVisibleSessions(
  sessions: readonly BridgeSessionSummary[],
): {
  visible: CatalogSession[];
  snapshots: Map<string, CachedLiveSummary> | undefined;
} {
  const visible: CatalogSession[] = [];
  const snapshots = new Map<string, CachedLiveSummary>();
  let duplicate = false;
  for (const session of sessions) {
    let snapshotValues: unknown[] | undefined;
    if (!duplicate) {
      if (snapshots.has(session.sessionId)) {
        duplicate = true;
      } else {
        snapshotValues = new Array(CATALOG_FIELDS.length);
      }
    }
    const projected: Record<string, unknown> = {};
    const record = session as unknown as Record<string, unknown>;
    let presentCount = 0;
    for (let index = 0; index < CATALOG_FIELDS.length; index++) {
      const field = CATALOG_FIELDS[index]!;
      if (!(field in record)) continue;
      const value = record[field];
      projected[field] = value;
      if (
        snapshotValues === undefined ||
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
      ) {
        continue;
      }
      if (Array.isArray(value) && value.length === 0) {
        snapshotValues[index] = EMPTY_ARRAY_FIELD;
      } else if (value !== null && typeof value === 'object') {
        const json = JSON.stringify(value);
        if (json === undefined) continue;
        snapshotValues[index] = new JsonFieldSnapshot(json);
      } else {
        snapshotValues[index] = value;
      }
      presentCount++;
    }
    visible.push(projected as unknown as CatalogSession);
    if (snapshotValues !== undefined) {
      snapshots.set(session.sessionId, {
        values: snapshotValues,
        presentCount,
        seenRun: 0,
      });
    }
  }
  return { visible, snapshots: duplicate ? undefined : snapshots };
}

function visibleSessionsMatchSnapshot(
  sessions: readonly BridgeSessionSummary[],
  snapshots: ReadonlyMap<string, CachedLiveSummary>,
  run: number,
): boolean {
  let visibleCount = 0;
  for (const session of sessions) {
    if (isHiddenCatalogSource(session.sourceType)) continue;
    const snapshot = snapshots.get(session.sessionId);
    if (!snapshot || snapshot.seenRun === run) return false;
    snapshot.seenRun = run;
    const record = session as unknown as Record<string, unknown>;
    let presentCount = 0;
    for (let index = 0; index < CATALOG_FIELDS.length; index++) {
      // Read the same fields the projection reads (`field in record`), so
      // non-enumerable getters on a bridge summary cannot hide changes.
      const field = CATALOG_FIELDS[index]!;
      if (!(field in record)) continue;
      const value = record[field];
      if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol'
      ) {
        continue;
      }
      presentCount++;
      const cachedValue = snapshot.values[index];
      if (cachedValue === EMPTY_ARRAY_FIELD) {
        if (!Array.isArray(value) || value.length !== 0) return false;
      } else if (cachedValue instanceof JsonFieldSnapshot) {
        if (
          value === null ||
          typeof value !== 'object' ||
          JSON.stringify(value) !== cachedValue.json
        ) {
          return false;
        }
      } else if (!Object.is(value, cachedValue)) {
        return false;
      }
    }
    if (presentCount !== snapshot.presentCount) return false;
    visibleCount++;
  }
  return visibleCount === snapshots.size;
}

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

let versionFingerprintCache = new WeakMap<
  AcpSessionBridge,
  Map<string, CachedLiveFingerprint>
>();

export function clearLiveFingerprintCache(): void {
  snapshotFingerprintCache = new WeakMap();
  versionFingerprintCache = new WeakMap();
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
  if (!version || typeof version !== 'object') {
    return undefined;
  }
  const { generation, revision, workspaceMatched } = version;
  if (
    typeof generation !== 'string' ||
    generation.length === 0 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    typeof workspaceMatched !== 'boolean'
  ) {
    return undefined;
  }
  return { generation, revision, workspaceMatched };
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
  const fenceKey = fencedIds.length > 0 ? `|f:${fencedIds.join(',')}` : '';
  const cached = snapshotFingerprintCache.get(bridge);
  if (cached) {
    cached.run += 1;
    if (
      visibleSessionsMatchSnapshot(rawLiveSessions, cached.sessions, cached.run)
    ) {
      if (cached.fenceKey === fenceKey) return cached.hash;
    }
  }
  const visibleSessions = rawLiveSessions
    .filter((session) => !isHiddenCatalogSource(session.sourceType))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const { visible, snapshots } =
    projectAndSnapshotVisibleSessions(visibleSessions);
  const visibleJson = JSON.stringify(visible);
  const hash = createHash('sha256');
  hash.update(visibleJson);
  if (fenceKey) hash.update(fenceKey);
  const digest = hash.digest('hex').slice(0, 24);
  if (snapshots) {
    snapshotFingerprintCache.set(bridge, {
      sessions: snapshots,
      fenceKey,
      hash: digest,
      run: 1,
    });
  } else {
    snapshotFingerprintCache.delete(bridge);
  }
  return digest;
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
    const bridgeCache = versionFingerprintCache.get(bridge);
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
      let targetCache = versionFingerprintCache.get(bridge);
      if (!targetCache) {
        targetCache = new Map();
        versionFingerprintCache.set(bridge, targetCache);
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
