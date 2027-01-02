/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '../components/ui/dropdown-menu';
import type {
  WebShellSidebarSessionMenuItemDescriptor,
  WebShellSidebarSessionMenuItemSlotProps,
  WebShellSidebarSessionRowSlotProps,
} from './slot-types';
import {
  SlotEntryBoundary,
  useHasSlotEntries,
  useListSlotEntries,
} from './WebShellSlotProvider';

export function SidebarSessionRowLeadingSlot(
  props: WebShellSidebarSessionRowSlotProps,
) {
  const entries = useListSlotEntries('sidebar.session.row.leading');
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="sidebar.session.row.leading"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.session.sessionId]}
        />
      ))}
    </>
  );
}

export function SidebarSessionRowTrailingSlot(
  props: WebShellSidebarSessionRowSlotProps,
) {
  const entries = useListSlotEntries('sidebar.session.row.trailing');
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="sidebar.session.row.trailing"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.session.sessionId]}
        />
      ))}
    </>
  );
}

export function useHasSidebarSessionMenuSlots(): boolean {
  return useHasSlotEntries('sidebar.session.menu.item');
}

function renderSidebarSessionMenuItem(
  item: WebShellSidebarSessionMenuItemDescriptor,
): ReactNode {
  return (
    <DropdownMenuItem
      variant={item.destructive ? 'destructive' : 'default'}
      disabled={item.disabled}
      textValue={item.label}
      onSelect={item.onSelect}
    >
      {item.icon}
      <span>{item.label}</span>
    </DropdownMenuItem>
  );
}

export function SidebarSessionMenuSlots({
  session,
  workspaceCwd,
  isActive,
  showSeparator = true,
}: Omit<WebShellSidebarSessionMenuItemSlotProps, 'renderItem'> & {
  readonly showSeparator?: boolean;
}) {
  const entries = useListSlotEntries('sidebar.session.menu.item');
  if (entries.length === 0) return null;
  const slotProps: WebShellSidebarSessionMenuItemSlotProps = {
    session,
    workspaceCwd,
    isActive,
    renderItem: renderSidebarSessionMenuItem,
  };
  return (
    <>
      {showSeparator && <DropdownMenuSeparator className="last:hidden" />}
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="sidebar.session.menu.item"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, session.sessionId]}
        />
      ))}
    </>
  );
}
