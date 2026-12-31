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
import type { SideTaskPendingPayload } from './side-task-first-submit';

export type { SideTaskPendingPayload } from './side-task-first-submit';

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
