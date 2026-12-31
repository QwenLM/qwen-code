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
  if (typeof tab['parentSessionId'] !== 'string') return;
  return {
    ...common,
    kind: 'side_task',
    sessionId: tab['sessionId'] as string | undefined,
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
): 'sideTask.creating' | 'queue.sendingNow' | undefined {
  const { creating, pending, preparing } = draft;
  if (
    removed ||
    draft.childUnavailable ||
    !(creating || pending || preparing)
  ) {
    return undefined;
  }
  return creating ? 'sideTask.creating' : 'queue.sendingNow';
}

export function getSideTaskCloseTabIds(
  tabs: readonly ArtifactPanelTab[],
  requestedIds: ReadonlySet<string>,
  removedSessionIds: ReadonlySet<string>,
  onBlocked: (message: 'sideTask.creating' | 'queue.sendingNow') => void,
): ReadonlySet<string> {
  let tabIds: ReadonlySet<string> | undefined;
  for (const tab of tabs) {
    if (!requestedIds.has(tab.id) || tab.kind !== 'side_task' || !tab.draft)
      continue;
    const blocked = getBlockedSideTaskCloseMessage(
      tab.draft,
      Boolean(tab.sessionId && removedSessionIds.has(tab.sessionId)),
    );
    if (blocked) {
      if (!tabIds) tabIds = new Set(requestedIds);
      (tabIds as Set<string>).delete(tab.id);
      onBlocked(blocked);
      continue;
    }
    if (!tab.sessionId) discardSideTaskDraftTab(tab.id, tab.draft.discard);
  }
  return tabIds ?? requestedIds;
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
