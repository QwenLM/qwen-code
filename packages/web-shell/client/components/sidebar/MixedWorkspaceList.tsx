/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { workspaceLabel } from '../../utils/workspace';
import type { ManagedSidebarWorkspaceOption } from '../managed/managed-sidebar-bridge';
import { orderWorkspaces } from './workspaceOrder';

export type WorkspaceSlot = 'local' | 'managed';
export const localWorkspaceOrderKey = (cwd: string) => `local:${cwd}`;
export const managedWorkspaceOrderKey = (id: string) => `managed:${id}`;

export function mixedWorkspaceRows<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
  managedOrder: readonly string[] = [],
  slots: readonly WorkspaceSlot[] = [],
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
  const ordered = orderWorkspaces(
    merged.filter((row): row is T => 'cwd' in row),
    order,
  );
  const ranks = new Map(managedOrder.map((id, i) => [id, i]));
  const remote = merged
    .filter((row): row is ManagedSidebarWorkspaceOption => !('cwd' in row))
    .sort(
      (a, b) =>
        (ranks.get(a.workspaceId) ?? ranks.size) -
        (ranks.get(b.workspaceId) ?? ranks.size),
    );
  const rows: Array<T | ManagedSidebarWorkspaceOption> = [];
  let l = 0;
  let m = 0;
  for (const source of slots) {
    if (source === 'local' && l < ordered.length) rows.push(ordered[l++]!);
    if (source === 'managed' && m < remote.length) rows.push(remote[m++]!);
  }
  // Saved slots already placed these rows by identity. Without a saved layout
  // every row is new, so all of them keep their label positions.
  const placed = new Set<T | ManagedSidebarWorkspaceOption>([
    ...ordered.slice(0, l),
    ...remote.slice(0, m),
  ]);
  for (const row of merged) {
    if (placed.has(row)) continue;
    rows.push('cwd' in row ? ordered[l++]! : remote[m++]!);
  }
  return { ordered, rows };
}

export function mixedWorkspaceView<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
  filter: string,
  managedOrder: readonly string[] = [],
  slots?: readonly WorkspaceSlot[],
) {
  const { ordered, rows } = mixedWorkspaceRows(
    local,
    managed,
    order,
    managedOrder,
    slots,
  );
  const visible =
    filter === 'all' ? rows : rows.filter((row): row is T => 'cwd' in row);
  const visibleKeys = visible.map((row) =>
    'cwd' in row
      ? localWorkspaceOrderKey(row.cwd)
      : managedWorkspaceOrderKey(row.workspaceId),
  );
  return { ordered, visible, visibleKeys };
}

export function workspaceMoveActions(
  key: string,
  canMove: boolean,
  index: number,
  total: number,
  move: (key: string, direction: -1 | 1) => void,
) {
  return {
    ...(canMove && index > 0 ? { moveUp: () => move(key, -1) } : {}),
    ...(canMove && index >= 0 && index < total - 1
      ? { moveDown: () => move(key, 1) }
      : {}),
  };
}

export function ManagedWorkspaceSlot({
  id,
  register,
  className,
}: {
  id: string;
  register: (id: string, node: HTMLDivElement | null) => void;
  className?: string;
}) {
  const ref = useCallback(
    (node: HTMLDivElement | null) => register(id, node),
    [id, register],
  );
  return (
    <div
      ref={ref}
      data-sidebar-managed-workspace={id}
      className={className ? `empty:hidden ${className}` : 'empty:hidden'}
    />
  );
}
