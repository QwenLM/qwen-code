/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SESSION_ARCHIVE_BATCH_SIZE } from '../../constants/sessions';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  markSessionCatalogArchived,
  markSessionCatalogDeleted,
  markStandaloneSessionCatalogDeleted,
} from '../../session-catalog/session-catalog-store';
import {
  getSessionIdentity,
  getWorkspaceScopeKey,
  isCancellableCard,
  isLiveVoiceCard,
  type SessionCard,
} from '../overview/overview-model';

export type EventInboxSessionMutation =
  | 'cancel'
  | 'release'
  | 'archive'
  | 'delete'
  | 'restore';
export type EventInboxSessionActionCapabilities = Record<
  EventInboxSessionMutation,
  boolean
>;

export function evaluateEventInboxSessionActions({
  card,
  session,
  trusted,
  duplicate,
  features,
}: {
  card: SessionCard;
  session: DaemonSessionSummary | undefined;
  trusted: boolean;
  duplicate: boolean;
  features: readonly string[];
}): EventInboxSessionActionCapabilities {
  const standalone = card.sourceType === 'standalone';
  const allowed =
    trusted && !!session && !isLiveVoiceCard(card) && !card.pendingPromptCount;
  const idle =
    allowed &&
    (card.status === 'idle' || card.status === 'error') &&
    !hasLiveWork(session) &&
    session.activeWorkState !== 'unknown' &&
    session.activeWorkState !== 'unsupported';
  return {
    cancel: allowed && !duplicate && isCancellableCard(card),
    release: idle && !duplicate && !card.isCurrent && card.isLive,
    archive:
      idle &&
      features.includes('session_archive') &&
      (standalone || features.includes('session_archive_idle_guard')),
    delete:
      idle &&
      !card.worktree &&
      (standalone || features.includes('session_delete_idle_guard')),
    restore:
      idle &&
      !standalone &&
      !!card.worktree?.worktreeRemoved &&
      card.worktree.canRestore === true &&
      features.includes('session_worktree_restore_v1'),
  };
}

export function inboxBatches(
  cards: SessionCard[],
  action: EventInboxSessionMutation,
) {
  const owners = new Map<string, SessionCard[]>();
  for (const card of cards) {
    const key = getWorkspaceScopeKey(card);
    if (!owners.has(key)) owners.set(key, []);
    owners.get(key)!.push(card);
  }
  const size = action === 'archive' ? SESSION_ARCHIVE_BATCH_SIZE : 1;
  const batches: SessionCard[][] = [];
  for (const group of owners.values()) {
    for (let i = 0; i < group.length; i += size)
      batches.push(group.slice(i, i + size));
  }
  return batches;
}

export async function mutateInboxSessions(
  client: DaemonClient,
  primary: string | undefined,
  cards: SessionCard[],
  action: 'archive' | 'delete',
  unavailable: string,
  captureDeletion?: (cwd: string) => (ids: string[]) => void,
  onDone?: (ids: string[]) => void,
) {
  const first = cards[0]!;
  const ids = cards.map((card) => card.sessionId);
  const standalone = first.sourceType === 'standalone';
  const ownerCwd = first.workspaceCwd || primary;
  const owner =
    standalone || !first.workspaceCwd || first.workspaceCwd === primary
      ? client
      : client.workspaceByCwd(first.workspaceCwd);
  const invalidate =
    !standalone && action === 'delete' && ownerCwd
      ? captureDeletion?.(ownerCwd)
      : undefined;
  const result =
    action === 'archive'
      ? standalone
        ? await client.archiveStandaloneSessions(ids)
        : await owner.archiveSessionsData(ids, { requireIdle: true })
      : standalone
        ? await client.deleteStandaloneSessions(ids)
        : await owner.deleteSessionsData(ids, { requireIdle: true });
  const done = new Set([
    ...result.notFound,
    ...('removed' in result
      ? result.removed
      : [...result.archived, ...result.alreadyArchived]),
  ]);
  invalidate?.([...done]);
  if (done.size > 0) {
    if (action === 'archive') {
      if (standalone || ownerCwd) {
        markSessionCatalogArchived(
          client,
          [...done],
          standalone ? undefined : ownerCwd,
        );
      }
    } else if (standalone) {
      markStandaloneSessionCatalogDeleted(client, [...done]);
    } else if (ownerCwd) {
      markSessionCatalogDeleted(client, [...done], ownerCwd);
    }
    onDone?.([...done]);
  }
  const failed = new Map<string, string>();
  for (const card of cards) {
    const error = result.errors.find((e) => e.sessionId === card.sessionId);
    if (error || !done.has(card.sessionId))
      failed.set(
        getSessionIdentity(card),
        error
          ? 'message' in error
            ? error.message
            : error.error
          : unavailable,
      );
  }
  return failed;
}
