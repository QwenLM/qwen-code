/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionStatusIcon } from '../sidebar/SessionStatusIcon';

/**
 * Fixed-width completion marker for compact rows that do not use `SessionRow`.
 * The slot is always reserved so a title never shifts when the dot appears.
 */
export function ManagedSessionUnreadSlot({ unread }: { unread: boolean }) {
  return (
    <span
      className="inline-flex w-4 shrink-0 justify-center"
      aria-hidden="true"
    >
      {unread && <SessionStatusIcon kind="unread" decorative rowHooks />}
    </span>
  );
}
