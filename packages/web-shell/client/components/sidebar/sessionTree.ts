/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  sortSessionStackSiblings,
  type SessionStackInfo,
} from './session-stack';

const STORAGE_PREFIX = 'qwen.web-shell.sidebar.session-tree-expanded:';

export type SessionTreeChildStatus =
  | 'approval'
  | 'input'
  | 'error'
  | 'running'
  | 'unread'
  | null;

export type SessionTreeChildStatusKey = Exclude<SessionTreeChildStatus, null>;

export type SessionTreeChildStatusCounts = Partial<
  Record<SessionTreeChildStatusKey, number>
>;

export const SESSION_TREE_CHILD_STATUS_ORDER: readonly SessionTreeChildStatusKey[] =
  ['approval', 'input', 'error', 'running', 'unread'];

const CHILD_STATUS_RANK: Record<SessionTreeChildStatusKey, number> = {
  approval: 0,
  input: 1,
  error: 2,
  running: 3,
  unread: 4,
};

export interface SessionTreeOptions {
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
  depth: 0 | 1;
  childCount: number;
  expanded: boolean;
  isLastChild: boolean;
  childStatus: SessionTreeChildStatus;
  childStatusCounts?: SessionTreeChildStatusCounts;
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
  childStatusCounts?: SessionTreeChildStatusCounts;
  stack?: SessionStackInfo;
  onToggle: () => void;
}

export function summarizeSessionTreeChildStatusSummary(
  children: readonly DaemonSessionSummary[],
  isSessionUnread?: (session: DaemonSessionSummary) => boolean,
): {
  status: SessionTreeChildStatus;
  counts: SessionTreeChildStatusCounts;
} {
  let best: SessionTreeChildStatusKey | null = null;
  const counts: SessionTreeChildStatusCounts = {};
  for (const child of children) {
    let status: SessionTreeChildStatusKey | null = null;
    if (child.isWaitingForPermission) status = 'approval';
    else if (child.isWaitingForUserQuestion) status = 'input';
    else if (child.hasTurnError) status = 'error';
    else if (hasLiveWork(child)) status = 'running';
    else if (isSessionUnread?.(child)) status = 'unread';
    if (status !== null) {
      counts[status] = (counts[status] ?? 0) + 1;
      if (
        best === null ||
        CHILD_STATUS_RANK[status] < CHILD_STATUS_RANK[best]
      ) {
        best = status;
      }
    }
  }
  return { status: best, counts };
}

export function summarizeSessionTreeChildStatus(
  children: readonly DaemonSessionSummary[],
  isSessionUnread?: (session: DaemonSessionSummary) => boolean,
): SessionTreeChildStatus {
  return summarizeSessionTreeChildStatusSummary(children, isSessionUnread)
    .status;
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
      const childStatusSummary =
        children.length > 0
          ? summarizeSessionTreeChildStatusSummary(children, isSessionUnread)
          : undefined;
      rows.push({
        session,
        depth: 0,
        childCount: children.length,
        expanded,
        isLastChild: false,
        childStatus: childStatusSummary?.status ?? null,
        ...(childStatusSummary?.status
          ? { childStatusCounts: childStatusSummary.counts }
          : {}),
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
      for (let i = 0; i < ordered.length; i += 1) {
        const child = ordered[i]!;
        rows.push({
          session: child,
          depth: 1,
          childCount: 0,
          expanded: false,
          isLastChild: i === ordered.length - 1,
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
 * Raises a preview root limit just enough to keep `activeSessionId` (and its
 * auto-expanded parent when it is a child) visible without changing the
 * caller's persisted visible count.
 */
export function resolveSessionTreeVisibleRootCount(
  rows: readonly SessionTreeRow[],
  baseRootLimit: number,
  activeSessionId: string | undefined,
): number {
  if (!activeSessionId) return baseRootLimit;
  const activeRootIndex = findSessionTreeRootIndex(
    rows,
    (session) => session.sessionId === activeSessionId,
  );
  if (activeRootIndex < 0) return baseRootLimit;
  return Math.max(baseRootLimit, activeRootIndex + 1);
}

/**
 * Computes root-space preview slicing for flat and grouped sidebar lists so
 * both an active session (or its auto-expanded parent) and an actively renamed
 * row beyond the preview bound stay visible.
 */
export function resolveSessionTreePreview(options: {
  rows: readonly SessionTreeRow[];
  baseRootLimit: number;
  activeSessionId: string | undefined;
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
