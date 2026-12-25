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
import { deriveSessionStacks } from './session-stack';

export interface SessionTreeControllers {
  toggleAll: (parentId: string) => void;
  /** Rows for one surface (a flat list or one group section). */
  buildRows: (sessions: readonly DaemonSessionSummary[]) => SessionTreeRow[];
  /** Per-row state to hand to the session row renderer. */
  renderOptions: (row: SessionTreeRow) => SessionTreeRenderOptions;
}

export interface UseSessionTreeOptions {
  isTouchActions?: boolean;
  editingSessionId?: string;
  /** Active session id in this surface; auto-expands its parent when it is a child. */
  activeSessionId?: string;
  /** Reports whether a child session has an unread completed turn. */
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
  /**
   * A superset of the rendered rows: the page before search filtering, still
   * excluding sessions the page itself hides, unioned with any content-search
   * ghost rows the section renders. `deriveSessionStacks` refuses an edge
   * whose counterpart is absent, so deriving from only the searched rows would
   * renumber a chain and truncate it while the chat header reads the whole
   * page, and deriving from only the page drops ghosts that cross-link it.
   */
  stackPageSessions?: readonly DaemonSessionSummary[];
}

/**
 * Expansion state for the sidebar's session tree, persisted per surface
 * (`storageId` is the workspace's sidebar storage id). Search results and the
 * currently open child session temporarily expand their parent without adding
 * it to storage; a stored parent still loses its stored entry on collapse.
 * Collapsing an active child's parent holds until the active session changes,
 * while a search-forced dismissal holds only for the current search hit set.
 */
export function useSessionTree(
  storageId: string,
  searchedSessions: readonly DaemonSessionSummary[],
  searchActive: boolean,
  options: UseSessionTreeOptions = {},
): SessionTreeControllers {
  const {
    activeSessionId,
    editingSessionId,
    isTouchActions,
    isSessionUnread,
    stackPageSessions,
  } = options;
  const [showAllParentIds, setShowAllParentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [focusedChildSessionId, setFocusedChildSessionId] = useState<
    string | null
  >(null);
  const focusChildRow = useCallback((sessionId: string | null) => {
    setFocusedChildSessionId((current) =>
      current === sessionId ? current : sessionId,
    );
  }, []);
  const blurChildRow = useCallback((sessionId: string) => {
    setFocusedChildSessionId((current) =>
      current === sessionId ? null : current,
    );
  }, []);
  const toggleAll = useCallback((parentId: string) => {
    setShowAllParentIds((current) => {
      const next = new Set(current);
      if (!next.delete(parentId)) next.add(parentId);
      return next;
    });
  }, []);
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(() =>
    readSessionTreeExpanded(storageId),
  );
  // A single dismissal slot would revive another parent as soon as the
  // user collapses a second stored parent, so these intents must compose.
  const [dismissedAutoExpand, setDismissedAutoExpand] = useState<{
    sessionId: string;
    parentIds: ReadonlySet<string>;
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
    setShowAllParentIds(new Set());
    setFocusedChildSessionId(null);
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
      dismissedAutoExpand.parentIds.has(activeChildParentId)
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
        if (showAllParentIds.has(parentId)) toggleAll(parentId);
        if (
          activeSessionId &&
          (isStored || (!isSearchForced && activeChildParentId === parentId))
        ) {
          // A stored collapse keeps its intent even when the active child
          // leaves the hit set. An unstored search-forced parent still
          // recovers its automatic expansion after search ends.
          setDismissedAutoExpand((current) => {
            const parentIds = new Set(
              current?.sessionId === activeSessionId ? current.parentIds : [],
            );
            parentIds.add(parentId);
            return { sessionId: activeSessionId, parentIds };
          });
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
        dismissedAutoExpand !== null &&
        dismissedAutoExpand.sessionId === activeSessionId &&
        dismissedAutoExpand.parentIds.has(parentId)
      ) {
        setDismissedAutoExpand((current) => {
          if (
            current === null ||
            current.sessionId !== activeSessionId ||
            !current.parentIds.has(parentId)
          ) {
            return current;
          }
          const parentIds = new Set(current.parentIds);
          parentIds.delete(parentId);
          return parentIds.size > 0
            ? { sessionId: current.sessionId, parentIds }
            : null;
        });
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
      showAllParentIds,
      toggleAll,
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

  useEffect(() => {
    setShowAllParentIds((current) => {
      if (current.size === 0) return current;
      const next = new Set<string>();
      for (const parentId of current) {
        if (
          expandedParentIds.has(parentId) ||
          forcedExpandedParentIds?.has(parentId)
        ) {
          next.add(parentId);
        }
      }
      return next.size === current.size ? current : next;
    });
  }, [expandedParentIds, forcedExpandedParentIds]);

  useEffect(() => {
    if (!focusedChildSessionId) return;
    const parentId = searchedSessions.find(
      (session) => session.sessionId === focusedChildSessionId,
    )?.parentSessionId;
    if (
      parentId &&
      (expandedParentIds.has(parentId) ||
        forcedExpandedParentIds?.has(parentId))
    ) {
      return;
    }
    setFocusedChildSessionId(null);
  }, [
    expandedParentIds,
    focusedChildSessionId,
    forcedExpandedParentIds,
    searchedSessions,
  ]);

  // One derivation for the whole page, shared by every group section: a chain
  // must not break because a surface renders a subset of the rows.
  const stacks = useMemo(
    () => deriveSessionStacks(stackPageSessions ?? searchedSessions),
    [searchedSessions, stackPageSessions],
  );

  const buildRows = useCallback(
    (sessions: readonly DaemonSessionSummary[]) => {
      const treeOptions: SessionTreeOptions = {
        expandedParentIds,
        activeSessionId,
        editingSessionId,
        focusedChildSessionId,
        showAllParentIds,
        childLimit: searchActive ? undefined : isTouchActions ? 3 : 5,
        ...(forcedExpandedParentIds
          ? { forceExpandedParentIds: forcedExpandedParentIds }
          : {}),
        ...(isSessionUnread ? { isSessionUnread } : {}),
        stacks,
      };
      return buildSessionTree(sessions, treeOptions);
    },
    [
      activeSessionId,
      editingSessionId,
      expandedParentIds,
      focusedChildSessionId,
      forcedExpandedParentIds,
      isSessionUnread,
      isTouchActions,
      searchActive,
      showAllParentIds,
      stacks,
    ],
  );

  const renderOptions = useCallback(
    (row: SessionTreeRow): SessionTreeRenderOptions => ({
      depth: row.depth,
      childCount: row.childCount,
      expanded: row.expanded,
      isLastChild: row.isLastChild,
      childStatus: row.childStatus,
      childStatusCount: row.childStatusCount,
      ...(row.stack ? { stack: row.stack } : {}),
      onToggle: () => toggle(row.session.sessionId),
      onRowFocus: () =>
        focusChildRow(row.depth === 1 ? row.session.sessionId : null),
      ...(row.depth === 1
        ? { onRowBlur: () => blurChildRow(row.session.sessionId) }
        : {}),
    }),
    [blurChildRow, focusChildRow, toggle],
  );

  return useMemo(
    () => ({ buildRows, renderOptions, toggleAll }),
    [buildRows, renderOptions, toggleAll],
  );
}
