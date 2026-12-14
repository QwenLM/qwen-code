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
  /**
   * The page before search filtering, when the rendered rows are a subset of
   * it. It still excludes sessions the page itself hides. `deriveSessionStacks`
   * refuses an edge whose counterpart is absent, so deriving from the searched
   * rows would renumber a chain and truncate it while the chat header still
   * reads the whole page.
   */
  stackPageSessions?: readonly DaemonSessionSummary[];
}

/**
 * Expansion state for the sidebar's session tree, persisted per surface
 * (`storageId` is the workspace's sidebar storage id). Search results and the
 * currently open child session temporarily expand their parent without writing
 * to storage; manually collapsing an auto-expanded parent holds until the
 * active session changes.
 */
export function useSessionTree(
  storageId: string,
  searchedSessions: readonly DaemonSessionSummary[],
  searchActive: boolean,
  options: UseSessionTreeOptions = {},
): SessionTreeControllers {
  const { activeSessionId, isSessionUnread, stackPageSessions } = options;
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(() =>
    readSessionTreeExpanded(storageId),
  );
  const [dismissedAutoExpand, setDismissedAutoExpand] = useState<{
    sessionId: string;
    parentId: string;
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

  const expandedParentIdsRef = useRef(expandedParentIds);
  expandedParentIdsRef.current = expandedParentIds;

  const toggle = useCallback(
    (parentId: string) => {
      const current = expandedParentIdsRef.current;
      const isStored = current.has(parentId);
      const isAutoExpanded = activeAutoExpandedParentId === parentId;
      if (isStored || isAutoExpanded) {
        if (activeSessionId && activeChildParentId === parentId) {
          setDismissedAutoExpand({ sessionId: activeSessionId, parentId });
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
      storageId,
    ],
  );

  const forcedExpandedParentIds = useMemo(() => {
    const parents = new Set<string>();
    if (searchActive) {
      for (const session of searchedSessions) {
        if (session.parentSessionId) parents.add(session.parentSessionId);
      }
    }
    if (activeAutoExpandedParentId) {
      parents.add(activeAutoExpandedParentId);
    }
    return parents.size > 0 ? parents : undefined;
  }, [activeAutoExpandedParentId, searchActive, searchedSessions]);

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
        ...(forcedExpandedParentIds
          ? { forceExpandedParentIds: forcedExpandedParentIds }
          : {}),
        ...(isSessionUnread ? { isSessionUnread } : {}),
        stacks,
      };
      return buildSessionTree(sessions, treeOptions);
    },
    [expandedParentIds, forcedExpandedParentIds, isSessionUnread, stacks],
  );

  const renderOptions = useCallback(
    (row: SessionTreeRow): SessionTreeRenderOptions => ({
      depth: row.depth,
      childCount: row.childCount,
      expanded: row.expanded,
      isLastChild: row.isLastChild,
      childStatus: row.childStatus,
      ...(row.stack ? { stack: row.stack } : {}),
      onToggle: () => toggle(row.session.sessionId),
    }),
    [toggle],
  );

  return useMemo(
    () => ({ buildRows, renderOptions }),
    [buildRows, renderOptions],
  );
}
