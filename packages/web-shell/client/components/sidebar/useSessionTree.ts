/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  buildSessionTree,
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
  type SessionTreeOptions,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';

export interface SessionTreeControllers {
  /** Rows for one surface (a flat list or one group section). */
  buildRows: (sessions: readonly DaemonSessionSummary[]) => SessionTreeRow[];
  /** Per-row state to hand to the session row renderer. */
  renderOptions: (row: SessionTreeRow) => SessionTreeRenderOptions;
}

export interface UseSessionTreeOptions {
  /** Active session id in this surface; auto-expands its parent when it is a child. */
  activeSessionId?: string;
  /** Reports whether a child session has an unread completed turn. */
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
}

/**
 * Expansion state for the sidebar's session tree, persisted per surface
 * (`storageId` is the workspace's sidebar storage id). Search results and the
 * currently open child session temporarily expand their parent without writing
 * to storage; manually collapsing an auto-expanded parent holds until the
 * active session changes, and collapsing a search-forced parent holds for the
 * current search hit set only, so the click never persists expansion.
 */
export function useSessionTree(
  storageId: string,
  searchedSessions: readonly DaemonSessionSummary[],
  searchActive: boolean,
  options: UseSessionTreeOptions = {},
): SessionTreeControllers {
  const { activeSessionId, isSessionUnread } = options;
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(() =>
    readSessionTreeExpanded(storageId),
  );
  const [dismissedAutoExpand, setDismissedAutoExpand] = useState<{
    sessionId: string;
    parentId: string;
  } | null>(null);
  // Parents the user collapsed while search forced them open, stamped with the
  // hit set they were dismissed under. The dismissal only subtracts from the
  // forced set, so it never reaches storage, and a changed hit set re-forces
  // the parent so a match is never left hiding behind it.
  const [searchDismissal, setSearchDismissal] = useState<{
    hitsKey: string;
    parentIds: ReadonlySet<string>;
  } | null>(null);
  // The lazy initializer already read this id; only a real id change (the
  // sidebar switching its primary workspace) re-reads storage. Without the
  // guard the mount effect would replace the Set and re-render every row once
  // for nothing.
  const previousStorageIdRef = useRef(storageId);
  useEffect(() => {
    if (previousStorageIdRef.current === storageId) return;
    previousStorageIdRef.current = storageId;
    setExpandedParentIds(readSessionTreeExpanded(storageId));
  }, [storageId]);

  useEffect(() => {
    setDismissedAutoExpand(null);
  }, [activeSessionId]);

  const activeChildParentId = useMemo(() => {
    if (!activeSessionId) return undefined;
    const active = searchedSessions.find(
      (session) => session.sessionId === activeSessionId,
    );
    return active?.parentSessionId;
  }, [activeSessionId, searchedSessions]);

  const activeAutoExpandedParentId =
    !searchActive &&
    activeSessionId &&
    activeChildParentId &&
    !(
      dismissedAutoExpand?.sessionId === activeSessionId &&
      dismissedAutoExpand.parentId === activeChildParentId
    )
      ? activeChildParentId
      : undefined;

  const searchForced = useMemo(() => {
    const parentIds = new Set<string>();
    const hitSessionIds: string[] = [];
    if (searchActive) {
      for (const session of searchedSessions) {
        if (!session.parentSessionId) continue;
        parentIds.add(session.parentSessionId);
        hitSessionIds.push(session.sessionId);
      }
    }
    return { parentIds, hitsKey: hitSessionIds.sort().join('\n') };
  }, [searchActive, searchedSessions]);
  // A dismissal must not come back if the hit set returns to the one it was
  // recorded under, so it is dropped as soon as that set stops being forced.
  useEffect(() => {
    setSearchDismissal((current) =>
      current && current.hitsKey !== searchForced.hitsKey ? null : current,
    );
  }, [searchForced.hitsKey]);
  const searchDismissedParentIds =
    searchDismissal && searchDismissal.hitsKey === searchForced.hitsKey
      ? searchDismissal.parentIds
      : undefined;

  const expandedParentIdsRef = useRef(expandedParentIds);
  expandedParentIdsRef.current = expandedParentIds;

  const toggle = useCallback(
    (parentId: string) => {
      const current = expandedParentIdsRef.current;
      const isStored = current.has(parentId);
      const isAutoExpanded = activeAutoExpandedParentId === parentId;
      const isSearchDismissed =
        searchDismissedParentIds?.has(parentId) === true;
      const isSearchForced =
        !isSearchDismissed && searchForced.parentIds.has(parentId);
      if (isStored || isAutoExpanded || isSearchForced) {
        // A search-forced parent must not also record the session-scoped
        // auto-expand dismissal: it would keep the parent collapsed after the
        // search ends, while the search-scoped dismissal itself expires.
        if (
          !isSearchForced &&
          activeSessionId &&
          activeChildParentId === parentId
        ) {
          setDismissedAutoExpand({ sessionId: activeSessionId, parentId });
        }
        if (isSearchForced) {
          const nextDismissed = new Set<string>(searchDismissedParentIds);
          nextDismissed.add(parentId);
          setSearchDismissal({
            hitsKey: searchForced.hitsKey,
            parentIds: nextDismissed,
          });
        }
        if (!isStored) return;
        const next = new Set(current);
        next.delete(parentId);
        writeSessionTreeExpanded(storageId, next);
        setExpandedParentIds(next);
        return;
      }
      if (
        dismissedAutoExpand?.parentId === parentId &&
        dismissedAutoExpand.sessionId === activeSessionId
      ) {
        setDismissedAutoExpand(null);
      }
      if (isSearchDismissed) {
        const nextDismissed = new Set<string>(searchDismissedParentIds);
        nextDismissed.delete(parentId);
        setSearchDismissal(
          nextDismissed.size > 0
            ? { hitsKey: searchForced.hitsKey, parentIds: nextDismissed }
            : null,
        );
      }
      const next = new Set(current);
      next.add(parentId);
      writeSessionTreeExpanded(storageId, next);
      setExpandedParentIds(next);
    },
    [
      activeAutoExpandedParentId,
      activeChildParentId,
      activeSessionId,
      dismissedAutoExpand,
      searchDismissedParentIds,
      searchForced,
      storageId,
    ],
  );

  const forcedExpandedParentIds = useMemo(() => {
    const parents = new Set(searchForced.parentIds);
    for (const parentId of searchDismissedParentIds ?? []) {
      parents.delete(parentId);
    }
    if (activeAutoExpandedParentId) {
      parents.add(activeAutoExpandedParentId);
    }
    return parents.size > 0 ? parents : undefined;
  }, [activeAutoExpandedParentId, searchDismissedParentIds, searchForced]);

  const buildRows = useCallback(
    (sessions: readonly DaemonSessionSummary[]) => {
      const treeOptions: SessionTreeOptions = {
        expandedParentIds,
        ...(forcedExpandedParentIds
          ? { forceExpandedParentIds: forcedExpandedParentIds }
          : {}),
        ...(isSessionUnread ? { isSessionUnread } : {}),
      };
      return buildSessionTree(sessions, treeOptions);
    },
    [expandedParentIds, forcedExpandedParentIds, isSessionUnread],
  );

  const renderOptions = useCallback(
    (row: SessionTreeRow): SessionTreeRenderOptions => ({
      depth: row.depth,
      childCount: row.childCount,
      expanded: row.expanded,
      isLastChild: row.isLastChild,
      childStatus: row.childStatus,
      onToggle: () => toggle(row.session.sessionId),
    }),
    [toggle],
  );

  return useMemo(
    () => ({ buildRows, renderOptions }),
    [buildRows, renderOptions],
  );
}
