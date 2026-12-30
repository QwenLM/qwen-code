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

export function mixedWorkspaceRows<T extends DaemonWorkspaceCapability>(
  local: readonly T[],
  managed: readonly ManagedSidebarWorkspaceOption[] | undefined,
  order: readonly string[],
) {
  if (!managed?.length) {
    const ordered = orderWorkspaces(local, order);
    return { ordered, rows: ordered };
  }
  const ranks = new Map(order.map((cwd, index) => [cwd, index]));
  const rank = (row: T | ManagedSidebarWorkspaceOption) =>
    ('cwd' in row ? ranks.get(row.cwd) : undefined) ?? order.length;
  const label = (row: T | ManagedSidebarWorkspaceOption) =>
    'cwd' in row ? workspaceLabel(row) : row.label;
  const rows = [...local, ...managed].sort(
    (a, b) => rank(a) - rank(b) || label(a).localeCompare(label(b)),
  );
  return { ordered: rows.filter((row): row is T => 'cwd' in row), rows };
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
