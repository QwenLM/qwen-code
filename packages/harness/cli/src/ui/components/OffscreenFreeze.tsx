/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { Box } from 'ink';
import { useTerminalViewport } from '../../ink/hooks/use-terminal-viewport.js';
import { useAlternateBuffer } from '../hooks/useAlternateBuffer.js';

type Props = {
  children: React.ReactNode;
  /**
   * Key capturing the layout-driving inputs for this subtree (e.g. terminal
   * width and fold/height constraints). When the key changes the cached
   * offscreen geometry is stale, so a new value forces a re-snapshot even
   * while the row is offscreen.
   */
  layoutKey: number | string;
};

/**
 * Keeps the last visible React element mounted after a complete history row
 * moves into native terminal scrollback. Returning the same element reference
 * lets React skip that subtree until the row becomes visible again.
 */
export function OffscreenFreeze({ children, layoutKey }: Props): React.ReactNode {
  'use no memo';

  const themeRevision = useThemeRevision();
  const cachedThemeRevision = useRef(themeRevision);
  const bypassFreeze = useAlternateBuffer();
  const [ref, entry, , measureNow] = useTerminalViewport();
  const cachedChildren = useRef(children);
  const cachedLayoutKey = useRef(layoutKey);
  const isVisible = measureNow() ?? entry.isVisible;
  const layoutChanged = !Object.is(cachedLayoutKey.current, layoutKey);

  if (
    isVisible ||
    bypassFreeze ||
    layoutChanged ||
    cachedThemeRevision.current !== themeRevision
  ) {
    cachedChildren.current = children;
    cachedLayoutKey.current = layoutKey;
    cachedThemeRevision.current = themeRevision;
  }

  return <Box ref={ref}>{cachedChildren.current}</Box>;
}
