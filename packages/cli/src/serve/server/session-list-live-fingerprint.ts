/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isHiddenCatalogSource } from '@qwen-code/serve/support/runtime/agent-session-source.js';
import type {
  AcpSessionBridge,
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
  const visible = rawLiveSessions
    .filter((session) => !isHiddenCatalogSource(session.sourceType))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map(projectListSummary);
  const fencedIds = pageSessionIds
    ? pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
        .sort()
    : [];
  const hash = createHash('sha256');
  hash.update(JSON.stringify(visible));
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
