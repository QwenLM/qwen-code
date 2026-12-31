/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { replaceVisibleOrder } from '../../sidebar-core/workspace-order-utils';
import type { ManagedSidebarWorkspaceOrder } from '../managed/managed-sidebar-bridge';
import type { WorkspaceSlot } from './MixedWorkspaceList';

function readSlots(key: string): WorkspaceSlot[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    if (
      Array.isArray(value) &&
      value.every((tag) => tag === 'local' || tag === 'managed')
    )
      return value;
  } catch {
    // Storage can be disabled by the host.
  }
  return [];
}

function source(key: string): WorkspaceSlot {
  return key.startsWith('managed:') ? 'managed' : 'local';
}

export function useMixedWorkspaceOrder({
  scope,
  hasManagedSource,
  localOrder,
  localCanReorder,
  saveLocalOrderChecked,
  managedOrderHandle: managed,
  onError,
}: {
  scope: string;
  hasManagedSource: boolean;
  localOrder: readonly string[];
  localCanReorder: boolean;
  saveLocalOrderChecked: (next: string[]) => Promise<boolean>;
  managedOrderHandle?: ManagedSidebarWorkspaceOrder;
  onError: (error: unknown) => void;
}) {
  const key =
    hasManagedSource && managed
      ? `qwen.web-shell.sidebar.mixed-workspace-slots:${JSON.stringify([scope, managed.scope])}`
      : undefined;
  const owner = useMemo(
    () => ({ key, initial: key ? readSlots(key) : [] }),
    [key],
  );
  const active = useRef(owner);
  active.current = owner;
  const pending = useRef<typeof owner | undefined>(undefined);
  const [layout, setLayout] = useState({
    owner,
    slots: owner.initial,
    saving: false,
  });
  const slots = layout.owner === owner ? layout.slots : owner.initial;
  const busy = layout.owner === owner && layout.saving;
  const saveOrder = useCallback(
    async (before: readonly string[], next: string[], moved: string) => {
      if (active.current !== owner || pending.current === owner) return;
      if (!hasManagedSource) return void (await saveLocalOrderChecked(next));
      // Without a provider scope the layout has no place to live.
      if (!managed) return;
      const kind = source(moved);
      if (kind === 'managed' ? !managed?.canReorder : !localCanReorder) return;
      const sequence = (keys: readonly string[]) =>
        keys
          .filter((k) => source(k) === kind)
          .map((k) => k.slice(kind.length + 1));
      const previous = sequence(before);
      const ids = sequence(next);
      const changed = ids.some((id, i) => id !== previous[i]);
      const nextSlots = next.map(source);
      const movedSlot = nextSlots.some((tag, i) => tag !== source(before[i]!));
      pending.current = owner;
      setLayout({ owner, slots: movedSlot ? nextSlots : slots, saving: true });
      let success = false;
      try {
        if (changed) {
          if (kind === 'managed' && managed)
            await managed.saveOrder(replaceVisibleOrder(ids, managed.order));
          else if (
            !(await saveLocalOrderChecked(replaceVisibleOrder(ids, localOrder)))
          )
            return;
        }
        success = true;
        if (key && movedSlot) {
          try {
            window.localStorage.setItem(key, JSON.stringify(nextSlots));
          } catch {
            // A full or disabled store must not turn a saved order into an error.
          }
        }
      } catch (error) {
        if (active.current === owner) onError(error);
      } finally {
        if (pending.current === owner) pending.current = undefined;
        if (active.current === owner)
          setLayout({
            owner,
            slots: success && movedSlot ? nextSlots : slots,
            saving: false,
          });
      }
    },
    [
      owner,
      hasManagedSource,
      managed,
      localCanReorder,
      localOrder,
      saveLocalOrderChecked,
      key,
      slots,
      onError,
    ],
  );
  return { slots, busy, saveOrder };
}
