/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';

/**
 * One primary-navigation entry, resolved by the host. The shared views render
 * icons, labels, and badges verbatim; deciding which entries exist, what they
 * mean, and what clicking them does stays with the host controller.
 */
export interface SidebarNavEntry {
  key: string;
  label: string;
  displayLabel?: string;
  active: boolean;
  disabled?: boolean;
  testId?: string;
  customId?: string;
  icon: ReactNode;
  iconOverlay?: ReactNode;
  trailingBadge?: ReactNode;
  onClick: () => void;
}

/**
 * A host-custom footer entry with its active state already resolved. The
 * shared footer never inspects pages or capabilities to compute activity.
 */
export interface SidebarFooterCustomItem {
  id: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}
