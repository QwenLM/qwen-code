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

const LIST_SUMMARY_FIELDS: ReadonlyArray<keyof BridgeSessionSummary> = [
  'sessionId',
  'workspaceCwd',
  'createdAt',
  'updatedAt',
  'lastUserPromptAt',
  'recencyAt',
  'displayName',
  'titleSource',
  'parentSessionId',
  'sourceType',
  'sourceId',
  'clientCount',
  'hasActivePrompt',
  'pendingPromptCount',
  'activeWorkState',
  'backgroundTurn',
  'hasRunningBackgroundTasks',
  'isWaitingForPermission',
  'isWaitingForUserQuestion',
  'pendingInteractionCount',
  'hasTurnError',
  'needsContinuation',
  'turnError',
  'pendingInteractions',
  'isArchived',
  'isPinned',
  'pinnedAt',
  'groupId',
  'color',
  'worktree',
  'branch',
  'baseCommit',
  'prs',
  'artifactCount',
  'artifactCountPending',
  'goal',
];

function projectListSummary(summary: BridgeSessionSummary): unknown {
  return Object.fromEntries(
    LIST_SUMMARY_FIELDS.filter((field) => field in summary).map((field) => [
      field,
      summary[field],
    ]),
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
