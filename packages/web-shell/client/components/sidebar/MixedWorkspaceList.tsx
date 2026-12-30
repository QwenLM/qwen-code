/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useCallback, type ReactNode } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { workspaceLabel } from '../../utils/workspace';
import type { ManagedSidebarWorkspaceOption } from '../managed/managed-sidebar-bridge';
import { orderWorkspaces } from './workspaceOrder';

export function mixedWorkspaceRows<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
) {
  if (managed === undefined) {
    const ordered = orderWorkspaces(local, order);
    return { ordered, rows: ordered };
  }
  const label = (row: T | ManagedSidebarWorkspaceOption) =>
    'cwd' in row ? workspaceLabel(row) : row.label;
  const merged = [...local, ...managed].sort((a, b) =>
    label(a).localeCompare(label(b)),
  );
  const ranks = new Map(order.map((cwd, index) => [cwd, index]));
  // A saved order only carries local cwds, so it may reorder local rows but
  // never push a managed row out of its label position.
  const ordered = merged
    .filter((row): row is T => 'cwd' in row)
    .sort(
      (a, b) =>
        (ranks.get(a.cwd) ?? order.length) - (ranks.get(b.cwd) ?? order.length),
    );
  const localQueue = [...ordered];
  const rows = merged.map((row) =>
    'cwd' in row ? (localQueue.shift() ?? row) : row,
  );
  return { ordered, rows };
}

/** Rows to paint, with local rows filled into their label positions. */
export function mixedWorkspaceView<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
  filter: string,
) {
  const { ordered, rows } = mixedWorkspaceRows(local, managed, order);
  const visible =
    filter === 'all' ? rows : rows.filter((row): row is T => 'cwd' in row);
  return { ordered, visible };
}

/**
 * A relative move steps through the local sequence. A managed group between two
 * local rows keeps its label position, so the row can visually skip it; that is
 * the price of letting every input mode reorder, since touch has no drag.
 */
export function workspaceMoveActions(
  cwd: string,
  canMove: boolean,
  index: number,
  total: number,
  move: (cwd: string, direction: -1 | 1) => void,
) {
  return {
    ...(canMove && index > 0 ? { moveUp: () => move(cwd, -1) } : {}),
    ...(canMove && index >= 0 && index < total - 1
      ? { moveDown: () => move(cwd, 1) }
      : {}),
  };
}

export function ManagedWorkspaceSlot({
  id,
  register,
}: {
  id: string;
  register: (id: string, node: HTMLDivElement | null) => void;
}) {
  const ref = useCallback(
    (node: HTMLDivElement | null) => register(id, node),
    [id, register],
  );
  return <div ref={ref} className="empty:hidden" />;
}
