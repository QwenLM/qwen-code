/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';

export type WebShellSidebarSlotContent = ReactNode | (() => ReactNode);

export interface WebShellSidebarFooterSlots {
  /** Full-width content above the expanded dock row (falls back to legacy `footer.render`). Hidden while collapsed. */
  above?: WebShellSidebarSlotContent;
  /** Replaces the default brand/status trigger content inside the expanded dock row. */
  primary?: WebShellSidebarSlotContent;
  /** Optional trailing controls inside the expanded dock row (empty by default). */
  actions?: WebShellSidebarSlotContent;
  /** Replaces the default icon inside the single collapsed bottom-left menu trigger. */
  railFooter?: WebShellSidebarSlotContent;
  /** Extra host section rendered inside the secondary popover menu before version metadata. */
  moreExtra?: WebShellSidebarSlotContent;
}

export function resolveSidebarSlot(
  slot?: WebShellSidebarSlotContent,
): ReactNode {
  const content = typeof slot === 'function' ? slot() : slot;
  return content === false || content === '' || content === 0 || content == null
    ? null
    : content;
}
