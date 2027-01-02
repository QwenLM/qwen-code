/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  buildSessionTree,
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
  type SessionTreeOptions,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';
import { deriveSessionStacks, type SessionStackInfo } from './session-stack';

function getActiveElements(element: HTMLElement): Element[] {
  const activeElements: Element[] = [];
  const pushActiveChain = (start: Element | null) => {
    let active = start;
    while (active) {
      activeElements.push(active);
      active = active.shadowRoot?.activeElement ?? null;
    }
  };
  const rootNode = element.getRootNode();
  if (rootNode instanceof Document || rootNode instanceof ShadowRoot) {
    pushActiveChain(rootNode.activeElement);
  }
  pushActiveChain(element.ownerDocument.activeElement);
  return activeElements;
}

function findElementById(root: ParentNode, id: string): Element | null {
  const escaped = id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return root.querySelector<Element>(`[id="${escaped}"]`);
}

function menuTriggeredByElement(menu: Element, element: HTMLElement): boolean {
  const visited = new Set<Element>();
  let current: Element | null = menu;
  while (current && !visited.has(current)) {
    visited.add(current);
    const menuId: string = current.id;
    const triggerIds = new Set(
      (current.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .filter(Boolean),
    );
    if (menuId) triggerIds.add(menuId);
    if (triggerIds.size === 0) return false;
    const rootNode = current.getRootNode();
    if (!(rootNode instanceof Document || rootNode instanceof ShadowRoot)) {
      return false;
    }
    const rowIds = new Set(
      Array.from(element.querySelectorAll<HTMLElement>('[id]')).map(
        (node) => node.id,
      ),
    );
    for (const triggerId of triggerIds) {
      if (rowIds.has(triggerId)) return true;
    }
    let parentMenu: Element | null = null;
    if (menuId) {
      if (
        Array.from(
          element.querySelectorAll<HTMLElement>('[aria-controls]'),
        ).some((trigger) => trigger.getAttribute('aria-controls') === menuId)
      ) {
        return true;
      }
      const controllers = Array.from(
        rootNode.querySelectorAll<HTMLElement>('[aria-controls]'),
      ).filter((node) => node.getAttribute('aria-controls') === menuId);
      for (const trigger of controllers) {
        if (element.contains(trigger)) return true;
        const menuAncestor = trigger.closest<HTMLElement>('[role="menu"]');
        if (menuAncestor) parentMenu = menuAncestor;
      }
    }
    for (const triggerId of triggerIds) {
      const trigger = findElementById(rootNode, triggerId);
      if (!trigger || trigger === current || current.contains(trigger)) {
        continue;
      }
      if (element.contains(trigger)) return true;
      const menuAncestor = trigger.closest<HTMLElement>('[role="menu"]');
      if (menuAncestor) parentMenu = menuAncestor;
    }
    if (!parentMenu || parentMenu === current) return false;
    current = parentMenu;
  }
  return false;
}

function isFocusedElement(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  const activeElements = getActiveElements(element);
  for (const active of activeElements) {
    if (element.contains(active)) return true;
  }
  for (const active of activeElements) {
    const menu = active.closest<HTMLElement>('[role="menu"]');
    if (menu !== null && menuTriggeredByElement(menu, element)) return true;
  }
  return false;
}

export interface SessionTreeControllers {
  stacks: ReadonlyMap<string, SessionStackInfo>;
  focusedChildSessionId: string | null;
  focusedDisclosureParentId: string | null;
  focusedSessionId: string | null;
  menuAnchorSessionId: string | null;
  focusDisclosure: (parentId: string, element: HTMLElement) => void;
  blurDisclosure: () => void;
  toggleAll: (parentId: string) => void;
  clearShowAll: (parentId: string) => void;
  /** Rows for one surface (a flat list or one group section). */
  buildRows: (
    sessions: readonly DaemonSessionSummary[],
    options?: {
      revealEditingParent?: boolean;
      continuationSessionIds?: ReadonlySet<string>;
    },
  ) => SessionTreeRow[];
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
  const [menuAnchorSessionId, setMenuAnchorSessionId] = useState<string | null>(
    null,
  );
  const focusedChildRowRef = useRef<{
    sessionId: string;
    element: HTMLElement;
  } | null>(null);
  const focusedDisclosureRef = useRef<{
    parentId: string;
    element: HTMLElement;
  } | null>(null);
  const [, invalidateFocusedRow] = useReducer(
    (version: number) => version + 1,
    0,
  );
  const focusReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const scheduleFocusReconcile = useCallback(() => {
    if (focusReconcileTimerRef.current !== null) return;
    focusReconcileTimerRef.current = setTimeout(() => {
      focusReconcileTimerRef.current = null;
      let changed = false;
      const currentChild = focusedChildRowRef.current;
      if (currentChild && !isFocusedElement(currentChild.element)) {
        focusedChildRowRef.current = null;
        changed = true;
      }
      const currentDisclosure = focusedDisclosureRef.current;
      if (currentDisclosure && !isFocusedElement(currentDisclosure.element)) {
        focusedDisclosureRef.current = null;
        changed = true;
      }
      if (changed) invalidateFocusedRow();
    }, 0);
  }, [invalidateFocusedRow]);
  useEffect(
    () => () => {
      if (focusReconcileTimerRef.current !== null) {
        clearTimeout(focusReconcileTimerRef.current);
        focusReconcileTimerRef.current = null;
      }
    },
    [],
  );
  const focusChildRow = useCallback(
    (sessionId: string, element: HTMLElement) => {
      const current = focusedChildRowRef.current;
      if (current?.sessionId === sessionId && current.element === element) {
        return;
      }
      focusedChildRowRef.current = { sessionId, element };
      invalidateFocusedRow();
    },
    [invalidateFocusedRow],
  );
  const blurChildRow = useCallback(() => {
    scheduleFocusReconcile();
  }, [scheduleFocusReconcile]);
  const focusDisclosure = useCallback(
    (parentId: string, element: HTMLElement) => {
      const current = focusedDisclosureRef.current;
      if (current?.parentId === parentId && current.element === element) {
        return;
      }
      focusedDisclosureRef.current = { parentId, element };
      invalidateFocusedRow();
    },
    [invalidateFocusedRow],
  );
  const blurDisclosure = useCallback(() => {
    scheduleFocusReconcile();
  }, [scheduleFocusReconcile]);
  const toggleAll = useCallback((parentId: string) => {
    setShowAllParentIds((current) => {
      const next = new Set(current);
      if (!next.delete(parentId)) next.add(parentId);
      return next;
    });
  }, []);
  const clearShowAll = useCallback((parentId: string) => {
    setShowAllParentIds((current) => {
      if (!current.has(parentId)) return current;
      const next = new Set(current);
      next.delete(parentId);
      return next;
    });
  }, []);
  const setRowMenuOpen = useCallback((sessionId: string, open: boolean) => {
    setMenuAnchorSessionId((current) => {
      if (open) return sessionId;
      return current === sessionId ? null : current;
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
    setMenuAnchorSessionId(null);
    focusedChildRowRef.current = null;
    focusedDisclosureRef.current = null;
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
        clearShowAll(parentId);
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
      clearShowAll,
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

  const focusedRow = focusedChildRowRef.current;
  const focusedChildSessionId =
    focusedRow && focusedRow.element.isConnected ? focusedRow.sessionId : null;
  const focusedDisclosure = focusedDisclosureRef.current;
  const focusedDisclosureParentId =
    focusedDisclosure && focusedDisclosure.element.isConnected
      ? focusedDisclosure.parentId
      : null;
  useLayoutEffect(() => {
    const childStale =
      focusedChildRowRef.current &&
      !isFocusedElement(focusedChildRowRef.current.element);
    const disclosureStale =
      focusedDisclosureRef.current &&
      !isFocusedElement(focusedDisclosureRef.current.element);
    if (childStale || disclosureStale) scheduleFocusReconcile();
  });

  // One derivation for the whole page, shared by every group section: a chain
  // must not break because a surface renders a subset of the rows.
  const stacks = useMemo(
    () => deriveSessionStacks(stackPageSessions ?? searchedSessions),
    [searchedSessions, stackPageSessions],
  );

  const buildRows = useCallback<SessionTreeControllers['buildRows']>(
    (sessions, options) => {
      const editingParentId =
        options?.revealEditingParent && editingSessionId
          ? sessions.find((session) => session.sessionId === editingSessionId)
              ?.parentSessionId
          : undefined;
      const expandedForRender = editingParentId
        ? new Set(forcedExpandedParentIds).add(editingParentId)
        : forcedExpandedParentIds;
      const treeOptions: SessionTreeOptions = {
        expandedParentIds,
        activeSessionId,
        editingSessionId,
        focusedChildSessionId,
        menuAnchorSessionId,
        showAllParentIds,
        childLimit: searchActive ? undefined : isTouchActions ? 3 : 5,
        ...(expandedForRender
          ? { forceExpandedParentIds: expandedForRender }
          : {}),
        ...(isSessionUnread ? { isSessionUnread } : {}),
        ...(options?.continuationSessionIds
          ? { continuationSessionIds: options.continuationSessionIds }
          : {}),
        stacks,
      };
      return buildSessionTree(sessions, treeOptions);
    },
    [
      activeSessionId,
      editingSessionId,
      expandedParentIds,
      focusedChildSessionId,
      menuAnchorSessionId,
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
      completedChildGoals: row.completedChildGoals,
      ...(row.childStatusCounts
        ? { childStatusCounts: row.childStatusCounts }
        : {}),
      ...(row.stack ? { stack: row.stack } : {}),
      onToggle: () => toggle(row.session.sessionId),
      onRowFocus: (element: HTMLElement) =>
        focusChildRow(row.session.sessionId, element),
      onRowBlur: blurChildRow,
      onRowMenuOpenChange: (open: boolean) =>
        setRowMenuOpen(row.session.sessionId, open),
    }),
    [blurChildRow, focusChildRow, setRowMenuOpen, toggle],
  );

  return useMemo(
    () => ({
      focusedChildSessionId,
      focusedDisclosureParentId,
      focusedSessionId: focusedChildSessionId ?? focusedDisclosureParentId,
      menuAnchorSessionId,
      focusDisclosure,
      blurDisclosure,
      stacks,
      buildRows,
      renderOptions,
      toggleAll,
      clearShowAll,
    }),
    [
      blurDisclosure,
      buildRows,
      clearShowAll,
      focusDisclosure,
      focusedChildSessionId,
      focusedDisclosureParentId,
      menuAnchorSessionId,
      renderOptions,
      stacks,
      toggleAll,
    ],
  );
}
