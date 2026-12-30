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

/**
 * Rows to paint plus what a relative move can reach. A move may only step onto
 * a visible neighbour, so a direction is offered when that neighbour is local;
 * hiding it everywhere would take reordering from touch users, who have no drag
 * fallback.
 */
export function mixedWorkspaceView<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
  filter: string,
) {
  const { ordered, rows } = mixedWorkspaceRows(local, managed, order);
  const visible =
    filter === 'all' ? rows : rows.filter((row): row is T => 'cwd' in row);
  const movableUp = new Set<string>();
  const movableDown = new Set<string>();
  visible.forEach((row, index) => {
    if (!('cwd' in row)) return;
    const previous = visible[index - 1];
    const next = visible[index + 1];
    if (previous && 'cwd' in previous) movableUp.add(row.cwd);
    if (next && 'cwd' in next) movableDown.add(row.cwd);
  });
  return { ordered, visible, movableUp, movableDown };
}

export function mixedWorkspaceRowNodes<T extends DaemonWorkspaceCapability>(
  rows: readonly (T | ManagedSidebarWorkspaceOption)[],
  register: (id: string, node: HTMLDivElement | null) => void,
  renderLocal: (row: T) => ReactNode,
): ReactNode[] {
  return rows.map((row) =>
    'cwd' in row ? (
      <Fragment key={`local:${row.cwd}`}>{renderLocal(row)}</Fragment>
    ) : (
      <ManagedWorkspaceSlot
        key={`managed:${row.workspaceId}`}
        id={row.workspaceId}
        register={register}
      />
    ),
  );
}

/**
 * A relative move may only step onto a visible neighbour. Offering it where the
 * neighbour is managed would move the row two visual steps, and dropping it
 * everywhere would take reordering from touch users, who have no drag fallback.
 */
export function workspaceMoveActions(
  cwd: string,
  canMove: boolean,
  up: ReadonlySet<string>,
  down: ReadonlySet<string>,
  move: (cwd: string, direction: -1 | 1) => void,
) {
  return {
    ...(canMove && up.has(cwd) ? { moveUp: () => move(cwd, -1) } : {}),
    ...(canMove && down.has(cwd) ? { moveDown: () => move(cwd, 1) } : {}),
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
