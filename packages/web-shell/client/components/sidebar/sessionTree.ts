/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SIDEBAR_SESSION_EXPAND_STEP } from '../../constants/sessions';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  sortSessionStackSiblings,
  type SessionStackInfo,
} from './session-stack';

const STORAGE_PREFIX = 'qwen.web-shell.sidebar.session-tree-expanded:';

export type SessionTreeChildStatus =
  | 'approval'
  | 'input'
  | 'continuation'
  | 'error'
  | 'running'
  | 'unread'
  | null;

const CHILD_STATUS_RANK: Record<
  Exclude<SessionTreeChildStatus, null>,
  number
> = {
  approval: 0,
  input: 1,
  continuation: 2,
  error: 3,
  running: 4,
  unread: 5,
};

export interface SessionTreeOptions {
  childLimit?: number;
  childVisibleCounts?: ReadonlyMap<string, number>;
  activeSessionId?: string;
  editingSessionId?: string;
  focusedChildSessionId?: string | null;
  menuAnchorSessionId?: string | null;
  expandedParentIds?: ReadonlySet<string>;
  /**
   * Parent ids rendered expanded regardless of the stored toggle. A search or
   * an active child session uses this so the target row is never hidden behind
   * a collapsed parent.
   */
  forceExpandedParentIds?: ReadonlySet<string>;
  /** Reports whether a child session has an unread completed turn. */
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
  /**
   * Stacked-session relations derived once for the whole workspace page. Child
   * rows are ordered bottom → top where the evidence relates them; the map is
   * built by the caller so every surface shares one derivation.
   */
  stacks?: ReadonlyMap<string, SessionStackInfo>;
}

export interface SessionTreeRow {
  session: DaemonSessionSummary;
  disclosure?: {
    parentId: string;
    parentLabel?: string;
    hidden: number;
    visibleCount: number;
    nextBatch: number;
    canCollapse: boolean;
    status: SessionTreeChildStatus;
    count: number;
  };
  depth: 0 | 1;
  childCount: number;
  expanded: boolean;
  isLastChild: boolean;
  childStatus: SessionTreeChildStatus;
  childStatusCount?: number;
  completedChildGoals?: number;
  /** Present only when the session belongs to a stack of two or more. */
  stack?: SessionStackInfo;
}

/** Tree state a session row needs to render its chevron, badge, and indent. */
export interface SessionTreeRenderOptions {
  depth: 0 | 1;
  childCount: number;
  expanded: boolean;
  isLastChild: boolean;
  childStatus: SessionTreeChildStatus;
  childStatusCount?: number;
  completedChildGoals?: number;
  stack?: SessionStackInfo;
  onToggle: () => void;
  onRowFocus?: (rowElement: HTMLElement) => void;
  onRowBlur?: () => void;
  onRowMenuOpenChange?: (open: boolean) => void;
}

function countCompletedGoals(children: readonly DaemonSessionSummary[]) {
  let completed = 0;
  for (const child of children) {
    if (!child.goal) return undefined;
    if (child.goal.status === 'complete') completed++;
  }
  return completed;
}

function childStatusOf(
  child: DaemonSessionSummary,
  isUnread?: SessionTreeOptions['isSessionUnread'],
): SessionTreeChildStatus {
  if (child.isWaitingForPermission === true) return 'approval';
  if (child.isWaitingForUserQuestion === true) return 'input';
  if (
    child.isWaitingForPermission === undefined &&
    child.isWaitingForUserQuestion === undefined
  ) {
    if (
      child.pendingInteractions?.some(
        (request) => request.kind === 'permission',
      )
    )
      return 'approval';
    if (
      child.pendingInteractions?.length ||
      (child.pendingInteractionCount ?? 0) > 0
    )
      return 'input';
  }
  const running = hasLiveWork(child);
  if (child.needsContinuation && !running && !child.backgroundTurn) {
    return 'continuation';
  }
  if (child.hasTurnError) return 'error';
  if (running) return 'running';
  return isUnread?.(child) ? 'unread' : null;
}

export function summarizeSessionTreeChildStatus(
  children: readonly DaemonSessionSummary[],
  isSessionUnread?: SessionTreeOptions['isSessionUnread'],
) {
  let status: SessionTreeChildStatus = null;
  let count = 0;
  for (const child of children) {
    const next = childStatusOf(child, isSessionUnread);
    if (!next) continue;
    if (next === status) count++;
    else if (!status || CHILD_STATUS_RANK[next] < CHILD_STATUS_RANK[status]) {
      status = next;
      count = 1;
    }
  }
  return { status, count };
}

function previewChildren(
  parentId: string,
  parentLabel: string | undefined,
  ordered: readonly DaemonSessionSummary[],
  options: SessionTreeOptions,
) {
  const {
    childLimit,
    activeSessionId,
    editingSessionId,
    focusedChildSessionId,
    menuAnchorSessionId,
    isSessionUnread,
  } = options;
  if (!childLimit || ordered.length <= childLimit) return { visible: ordered };
  const requestedCount = options.childVisibleCounts?.get(parentId);
  const visibleLimit = Math.max(childLimit, requestedCount ?? childLimit);
  const isPinned = (child: DaemonSessionSummary) =>
    child.sessionId === activeSessionId ||
    child.sessionId === editingSessionId ||
    child.sessionId === focusedChildSessionId ||
    child.sessionId === menuAnchorSessionId;
  if (visibleLimit >= ordered.length) {
    let pinnedCount = 0;
    for (const child of ordered) {
      if (isPinned(child)) pinnedCount += 1;
    }
    if (ordered.length <= Math.max(childLimit, pinnedCount)) {
      return { visible: ordered };
    }
    return {
      visible: ordered,
      disclosure: {
        parentId,
        ...(parentLabel ? { parentLabel } : {}),
        hidden: 0,
        visibleCount: ordered.length,
        nextBatch: 0,
        canCollapse: true,
        status: null,
        count: 0,
      },
    };
  }
  const ranked = ordered.map((child) => {
    const pinned = isPinned(child);
    const status = childStatusOf(child, isSessionUnread);
    return {
      child,
      status,
      rank: pinned ? -1 : status ? CHILD_STATUS_RANK[status] : Infinity,
    };
  });
  ranked.sort((a, b) => a.rank - b.rank);
  const pinnedCount = ranked.filter((item) => item.rank === -1).length;
  const limit = Math.max(visibleLimit, pinnedCount);
  const selected = new Set(ranked.slice(0, limit).map(({ child }) => child));
  const visible = ordered.filter((child) => selected.has(child));
  const hidden = ranked.slice(limit);
  const canCollapse = visible.length > Math.max(childLimit, pinnedCount);
  if (!hidden.length && !canCollapse) return { visible };
  // Finish the pending work batch before revealing unrelated history.
  let attentionCount = 0;
  const status = hidden[0]?.status ?? null;
  let count = 0;
  for (const item of hidden) {
    if (!item.status) break;
    attentionCount += 1;
    if (item.status === status) count += 1;
  }
  return {
    visible,
    disclosure: {
      parentId,
      ...(parentLabel ? { parentLabel } : {}),
      hidden: hidden.length,
      visibleCount: visible.length,
      nextBatch: Math.min(
        SIDEBAR_SESSION_EXPAND_STEP,
        attentionCount || hidden.length,
      ),
      canCollapse,
      status,
      count,
    },
  };
}

/**
 * Orders a page of sessions so derived sessions render under their spawner.
 * The daemon caps nesting at one level, so the result never has a depth above
 * one. A child is emitted right after its parent and only when the parent is
 * expanded; roots keep the page's activity order. A child whose parent is not
 * in the page keeps its own row (depth 0) so it stays reachable.
 */
export function buildSessionTree(
  sessions: readonly DaemonSessionSummary[],
  options: SessionTreeOptions = {},
): SessionTreeRow[] {
  const expandedParentIds = options.expandedParentIds;
  const forceExpandedParentIds = options.forceExpandedParentIds;
  const isSessionUnread = options.isSessionUnread;
  const rootIds = new Set<string>();
  for (const session of sessions) {
    if (!session.parentSessionId) rootIds.add(session.sessionId);
  }
  const childrenByParent = new Map<string, DaemonSessionSummary[]>();
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (!parentId || !rootIds.has(parentId)) continue;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(session);
    childrenByParent.set(parentId, children);
  }

  const rows: SessionTreeRow[] = [];
  const stacks = options.stacks;
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (!parentId) {
      const children = childrenByParent.get(session.sessionId) ?? [];
      const expanded =
        children.length > 0 &&
        (expandedParentIds?.has(session.sessionId) === true ||
          forceExpandedParentIds?.has(session.sessionId) === true);
      const { status: childStatus, count: childStatusCount } =
        summarizeSessionTreeChildStatus(children, isSessionUnread);
      rows.push({
        session,
        depth: 0,
        childCount: children.length,
        expanded,
        isLastChild: false,
        childStatus,
        childStatusCount,
        completedChildGoals:
          !expanded && !childStatus && children.length > 0
            ? countCompletedGoals(children)
            : undefined,
        ...(stacks?.get(session.sessionId)
          ? { stack: stacks.get(session.sessionId) }
          : {}),
      });
      if (!expanded) continue;
      // Stacked siblings render bottom → top; unrelated children keep the
      // page's activity order. Nesting stays at one level regardless.
      const ordered = stacks
        ? sortSessionStackSiblings(children, stacks)
        : children;
      const { visible, disclosure } = previewChildren(
        session.sessionId,
        session.displayName?.trim() || session.sessionId.slice(0, 8),
        ordered,
        options,
      );
      for (let i = 0; i < visible.length; i += 1) {
        const child = visible[i]!;
        const isLastChild = i === visible.length - 1;
        rows.push({
          session: child,
          depth: 1,
          childCount: 0,
          expanded: false,
          isLastChild,
          ...(isLastChild && disclosure ? { disclosure } : {}),
          childStatus: null,
          ...(stacks?.get(child.sessionId)
            ? { stack: stacks.get(child.sessionId) }
            : {}),
        });
      }
      continue;
    }
    // A child whose parent is in the page was already emitted under it. When
    // the parent is absent — archived, pinned into another surface, or outside
    // the loaded page — the child keeps a flat row so it stays reachable: no
    // other sidebar list would show an unarchived child of an archived parent.
    if (rootIds.has(parentId)) continue;
    rows.push({
      session,
      depth: 0,
      childCount: 0,
      expanded: false,
      isLastChild: false,
      childStatus: null,
      ...(stacks?.get(session.sessionId)
        ? { stack: stacks.get(session.sessionId) }
        : {}),
    });
  }
  return rows;
}

export function countSessionTreeRoots(rows: readonly SessionTreeRow[]): number {
  let count = 0;
  for (const row of rows) {
    if (row.depth === 0) count += 1;
  }
  return count;
}

/**
 * Slices a tree sequence by top-level root budget so expanding a visible parent
 * reveals its children instead of clipping them at the preview limit.
 */
export function sliceSessionTreeRows(
  rows: readonly SessionTreeRow[],
  rootLimit: number,
): SessionTreeRow[] {
  if (rootLimit <= 0) return [];
  const sliced: SessionTreeRow[] = [];
  let roots = 0;
  for (const row of rows) {
    if (row.depth === 0) {
      if (roots >= rootLimit) break;
      roots += 1;
      sliced.push(row);
    } else if (roots > 0) {
      sliced.push(row);
    }
  }
  return sliced;
}

/**
 * Returns the 0-based root index that owns the first matching row (its own
 * root index for depth 0, or its parent's root index for depth 1), or -1.
 */
export function findSessionTreeRootIndex(
  rows: readonly SessionTreeRow[],
  predicate: (session: DaemonSessionSummary) => boolean,
): number {
  let rootIndex = -1;
  for (const row of rows) {
    if (row.depth === 0) rootIndex += 1;
    if (predicate(row.session)) return rootIndex;
  }
  return -1;
}

/**
 * Raises a preview root limit just enough to keep `activeSessionId` and a
 * keyboard-focused child (with their expanded parents) visible without
 * changing the caller's persisted visible count.
 */
export function resolveSessionTreeVisibleRootCount(
  rows: readonly SessionTreeRow[],
  baseRootLimit: number,
  activeSessionId: string | undefined,
  focusedSessionId?: string,
  menuAnchorSessionId?: string,
): number {
  let visibleCount = baseRootLimit;
  for (const sessionId of [
    activeSessionId,
    focusedSessionId,
    menuAnchorSessionId,
  ]) {
    if (!sessionId) continue;
    const rootIndex = findSessionTreeRootIndex(
      rows,
      (session) => session.sessionId === sessionId,
    );
    if (rootIndex >= 0) {
      visibleCount = Math.max(visibleCount, rootIndex + 1);
    }
  }
  return visibleCount;
}

/**
 * Computes root-space preview slicing for flat and grouped sidebar lists so
 * both an active session, a keyboard-focused child, their expanded parents,
 * and an actively renamed row beyond the preview bound stay visible.
 */
export function resolveSessionTreePreview(options: {
  rows: readonly SessionTreeRow[];
  baseRootLimit: number;
  activeSessionId: string | undefined;
  focusedSessionId?: string | null;
  menuAnchorSessionId?: string | null;
  canLimit: boolean;
  isEditingSession?: (session: DaemonSessionSummary) => boolean;
}): {
  rootCount: number;
  visibleCount: number;
  editingBeyondBound: boolean;
  previewLimited: boolean;
  displayedRows: readonly SessionTreeRow[];
} {
  const rootCount = countSessionTreeRoots(options.rows);
  const visibleCount = resolveSessionTreeVisibleRootCount(
    options.rows,
    options.baseRootLimit,
    options.activeSessionId,
    options.focusedSessionId ?? undefined,
    options.menuAnchorSessionId ?? undefined,
  );
  const editingBeyondBound =
    options.isEditingSession !== undefined &&
    findSessionTreeRootIndex(options.rows, options.isEditingSession) >=
      visibleCount;
  const previewLimited =
    options.canLimit && !editingBeyondBound && rootCount > visibleCount;
  const displayedRows = previewLimited
    ? sliceSessionTreeRows(options.rows, visibleCount)
    : options.rows;
  return {
    rootCount,
    visibleCount,
    editingBeyondBound,
    previewLimited,
    displayedRows,
  };
}

export function readSessionTreeExpanded(storageId: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${storageId}`);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
}

export function writeSessionTreeExpanded(
  storageId: string,
  parentIds: ReadonlySet<string>,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${storageId}`,
      JSON.stringify([...parentIds]),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}
