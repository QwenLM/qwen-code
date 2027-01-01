/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getComposerDraftStorageKey,
  loadComposerDraft,
} from '../../hooks/composer-draft-storage';
import { clearComposerDraftIfMatches } from '../../hooks/useComposerCore';
import type { ArtifactPanelTab } from './ArtifactPanel';
import type {
  SideTaskDraftState,
  SideTaskPendingPayload,
} from './side-task-first-submit';

export type { SideTaskPendingPayload } from './side-task-first-submit';

export interface PersistedSideTaskTab {
  id: string;
  kind: 'side_task';
  title: string;
  sessionId?: string;
  parentSessionId: string;
  workspaceCwd?: string;
}

export function parseSideTaskPersistedTab(
  tab: Record<string, unknown>,
  common: { id: unknown; title: unknown },
): PersistedSideTaskTab | undefined {
  if (
    typeof tab['parentSessionId'] !== 'string' ||
    (tab['sessionId'] !== undefined && typeof tab['sessionId'] !== 'string')
  )
    return;
  return {
    ...common,
    kind: 'side_task',
    sessionId: tab['sessionId'],
    parentSessionId: tab['parentSessionId'],
    workspaceCwd: tab['workspaceCwd'] as string | undefined,
  } as PersistedSideTaskTab;
}

export function serializeSideTaskTab(
  tab: Extract<ArtifactPanelTab, { kind: 'side_task' }>,
): PersistedSideTaskTab[] {
  if (!tab.sessionId && !tab.draft) return [];
  return [
    {
      id: tab.id,
      kind: tab.kind,
      title: tab.title,
      ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
      parentSessionId: tab.parentSessionId,
      workspaceCwd: tab.workspaceCwd,
    },
  ];
}

export function getBlockedSideTaskCloseMessage(
  draft: SideTaskDraftState,
  removed: boolean,
): 'sideTask.creating' | 'sideTask.closeBlocked' | undefined {
  const { creating, pending, preparing: draftPreparing } = draft;
  const preparing = draftPreparing && !draft.restore;
  if (
    removed ||
    draft.childUnavailable ||
    !(creating || pending || preparing)
  ) {
    return undefined;
  }
  return creating ? 'sideTask.creating' : 'sideTask.closeBlocked';
}

export function getSideTaskCloseTabIds(
  tabs: readonly ArtifactPanelTab[],
  requestedIds: ReadonlySet<string>,
  removedSessionIds: ReadonlySet<string>,
  onBlocked: (message: 'sideTask.creating' | 'sideTask.closeBlocked') => void,
  onAbandonChild?: (sessionId: string, workspaceCwd?: string) => void,
): ReadonlySet<string> {
  let tabIds: ReadonlySet<string> | undefined;
  for (const tab of tabs) {
    if (!requestedIds.has(tab.id) || tab.kind !== 'side_task' || !tab.draft)
      continue;
    const removed = Boolean(
      tab.sessionId && removedSessionIds.has(tab.sessionId),
    );
    const blocked = getBlockedSideTaskCloseMessage(tab.draft, removed);
    if (blocked) {
      if (!tabIds) tabIds = new Set(requestedIds);
      (tabIds as Set<string>).delete(tab.id);
      onBlocked(blocked);
      continue;
    }
    if (!removed && tab.draft.childUnavailable && tab.sessionId) {
      onAbandonChild?.(tab.sessionId, tab.workspaceCwd);
    }
    if (!tab.sessionId) discardSideTaskDraftTab(tab.id, tab.draft.discard);
  }
  return tabIds ?? requestedIds;
}

interface SideTaskWorkspaceClient {
  archiveSessionsData?: (
    ids: string[],
    options?: { requireIdle?: boolean },
  ) => Promise<unknown>;
  workspaceByCwd?: (cwd: string) => SideTaskWorkspaceClient | undefined;
}

export function archiveAbandonedSideTaskChild(
  workspace: { client?: SideTaskWorkspaceClient } | undefined,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
  onArchived?: (sessionId: string) => void,
): void {
  if (!sessionId) return;
  const client = workspace?.client;
  if (!client) return;
  try {
    const runtime = workspaceCwd?.trim()
      ? client.workspaceByCwd?.(workspaceCwd)
      : client;
    const archive = runtime?.archiveSessionsData;
    if (!archive) return;
    void Promise.resolve(
      archive.call(runtime, [sessionId], { requireIdle: true }),
    ).then(
      (result) => {
        const value = result as
          | { archived?: unknown; alreadyArchived?: unknown }
          | undefined;
        const archived = [
          ...(Array.isArray(value?.archived) ? value.archived : []),
          ...(Array.isArray(value?.alreadyArchived)
            ? value.alreadyArchived
            : []),
        ];
        if (archived.includes(sessionId)) onArchived?.(sessionId);
      },
      () => undefined,
    );
  } catch {
    // Best-effort cleanup of an inaccessible child; recovery/close still proceeds.
  }
}

export function canRecoverSideTaskDraft(
  activeTabs: readonly ArtifactPanelTab[],
  savedTabs: readonly (readonly ArtifactPanelTab[])[],
  tabId: string,
): boolean {
  const target = activeTabs.find(
    (tab) => tab.id === tabId && tab.kind === 'side_task',
  );
  if (!target || target.kind !== 'side_task') return false;
  return ![...activeTabs, ...savedTabs.flat()].some(
    (tab) =>
      tab.kind === 'side_task' &&
      tab.id !== tabId &&
      tab.parentSessionId === target.parentSessionId &&
      !tab.sessionId &&
      Boolean(tab.draft),
  );
}

export function recoverSideTaskDraftTabs(
  tabs: readonly ArtifactPanelTab[],
  tabId: string,
  pending: SideTaskPendingPayload,
): ArtifactPanelTab[] {
  return tabs.map((tab) => {
    if (tab.id !== tabId || tab.kind !== 'side_task') return tab;
    const { sessionId: _sessionId, ...rest } = tab;
    return {
      ...rest,
      draft: { choices: pending.choices, recovered: pending },
    };
  });
}

export function discardSideTaskDraftTab(
  tabId: string,
  discard?: () => void,
): void {
  if (discard) {
    discard();
    return;
  }
  const key = getComposerDraftStorageKey(undefined, tabId);
  clearComposerDraftIfMatches(key, loadComposerDraft(key) ?? '');
}
