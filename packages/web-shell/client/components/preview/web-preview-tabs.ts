/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomUUID } from '../../utils/random-uuid.js';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import { isWebPreviewViewport, type WebPreviewState } from './web-preview';

type PreviewTab = Extract<ArtifactPanelTab, { kind: 'web_preview' }>;

export function isTabViewport(
  value: unknown,
): value is WebPreviewState['viewport'] {
  return isWebPreviewViewport(value);
}

export function blankPreviewTab(
  tabs: readonly ArtifactPanelTab[],
  activeId: string | null,
  title: string,
): PreviewTab {
  const blanks = tabs.filter(
    (tab): tab is PreviewTab => tab.kind === 'web_preview' && !tab.url,
  );
  return (
    blanks.find((tab) => tab.id === activeId) ??
    blanks[0] ?? {
      id: `web-preview:${randomUUID()}`,
      kind: 'web_preview',
      title,
      url: '',
      viewport: 'desktop',
    }
  );
}

export function livePreviewTab(
  tabs: readonly ArtifactPanelTab[],
  url: URL,
  title: string,
  sessionId: string | null | undefined,
  workspaceId?: string,
  cwd?: string,
): PreviewTab {
  const liveSource = sessionId
    ? JSON.stringify([workspaceId, cwd, sessionId])
    : undefined;
  const existing =
    liveSource &&
    tabs.find(
      (tab): tab is PreviewTab =>
        tab.kind === 'web_preview' &&
        tab.liveSource === liveSource &&
        tab.url === url.href,
    );
  if (existing)
    return existing.title === title ? existing : { ...existing, title };
  return {
    id: `web-preview:${randomUUID()}`,
    kind: 'web_preview',
    title,
    liveSource,
    url: url.href,
    viewport: 'desktop',
  };
}

type StoredTab =
  | PreviewTab
  | { kind: Exclude<ArtifactPanelTab['kind'], 'web_preview'> };

export function tabsWithPendingPreviews(
  tabs: readonly ArtifactPanelTab[],
  saved?: { pendingRestore?: boolean; tabs: readonly ArtifactPanelTab[] },
  persisted?: { tabs: readonly StoredTab[] },
) {
  // Restore merges by ID. A mounted tab may already have navigated away
  // from its saved URL, so prefer it to either pending snapshot.
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  for (const tab of [
    ...(saved?.pendingRestore ? saved.tabs : []),
    ...(persisted?.tabs ?? []),
  ]) {
    if (tab.kind === 'web_preview' && !byId.has(tab.id)) byId.set(tab.id, tab);
  }
  return byId;
}

export function removePendingPreviews<T extends { id: string; kind: string }>(
  state: { tabs: T[]; activeTabId: string | null; open: boolean } | undefined,
  tabIds: ReadonlySet<string>,
) {
  if (!state) return false;
  const tabs = state.tabs.filter((tab) => !tabIds.has(tab.id));
  if (tabs.length === state.tabs.length) return false;
  state.tabs = tabs;
  if (state.activeTabId && tabIds.has(state.activeTabId))
    state.activeTabId = tabs[0]?.id ?? null;
  if (tabs.length === 0) state.open = false;
  return true;
}

export function preserveMountedPreviewOrder(
  tabs: readonly ArtifactPanelTab[],
  mountedTabs: readonly ArtifactPanelTab[],
): ArtifactPanelTab[] {
  const mountedOrder = new Map<string, number>();
  for (const tab of mountedTabs) {
    if (tab.kind === 'web_preview') mountedOrder.set(tab.id, mountedOrder.size);
  }
  if (mountedOrder.size === 0) return [...tabs];
  const previews = tabs.filter(
    (tab): tab is PreviewTab => tab.kind === 'web_preview',
  );
  const ordered = [...previews].sort((a, b) => {
    const left = mountedOrder.get(a.id);
    const right = mountedOrder.get(b.id);
    if (left !== undefined && right !== undefined) return left - right;
    if (left !== undefined) return -1;
    if (right !== undefined) return 1;
    return 0;
  });
  let index = 0;
  return tabs.map((tab) =>
    tab.kind === 'web_preview' ? ordered[index++]! : tab,
  );
}

export function restoreArtifactPanelTabs({
  candidateTabs,
  currentById,
  tabsOpenedDuringRestore,
  removedSideTaskSessionIds,
  closedTabIds,
  splitViewSettled,
  mainView,
  splitSessionIds,
}: {
  candidateTabs: readonly ArtifactPanelTab[];
  currentById: ReadonlyMap<string, ArtifactPanelTab>;
  tabsOpenedDuringRestore: readonly ArtifactPanelTab[];
  removedSideTaskSessionIds: ReadonlySet<string>;
  closedTabIds: ReadonlySet<string>;
  splitViewSettled: boolean;
  mainView: unknown;
  splitSessionIds: readonly string[];
}): ArtifactPanelTab[] {
  const merged = candidateTabs.filter((tab) => {
    // A tab reopened after a close supersedes the pending restore snapshot.
    if (
      !currentById.has(tab.id) &&
      (closedTabIds.has(tab.id) || tab.kind === 'web_preview')
    ) {
      return false;
    }
    if (
      tab.kind === 'side_task' &&
      tab.sessionId &&
      removedSideTaskSessionIds.has(tab.sessionId)
    ) {
      return false;
    }
    return (
      // Once the split decision is final, drop stale pane-bound tabs before
      // they can be selected active and mount a foreign collection; while
      // the decision is pending, commit and let the settled sweep reclaim.
      !splitViewSettled ||
      !(
        (tab.kind === 'token_usage' || tab.kind === 'context_usage') &&
        tab.closeWithPane &&
        (mainView !== 'split' ||
          tab.sessionId === undefined ||
          !splitSessionIds.includes(tab.sessionId))
      )
    );
  });
  return preserveMountedPreviewOrder(merged, tabsOpenedDuringRestore);
}

export function updatePreviewTab(
  tabs: readonly ArtifactPanelTab[],
  tabId: string,
  state: WebPreviewState,
): ArtifactPanelTab[] {
  return tabs.map((tab) => {
    if (tab.id !== tabId || tab.kind !== 'web_preview') return tab;
    const navigated = state.url !== tab.url;
    return {
      ...tab,
      title: navigated ? state.url || tab.title : tab.title,
      liveSource: navigated ? undefined : tab.liveSource,
      url: state.url,
      viewport: state.viewport,
    };
  });
}
