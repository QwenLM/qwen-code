/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useMemo, useState, type ReactNode } from 'react';

type NavigationVisibility = readonly [boolean, (visible: boolean) => void];

export const ChatNavigationContext = createContext<{
  viewport: NavigationVisibility;
  timeline: NavigationVisibility;
} | null>(null);

// Keep each rail's last measurement above the keyed session subtree. The new
// transcript can mount with the right layout before its first geometry read.
export function ChatNavigationProvider({ children }: { children: ReactNode }) {
  const [viewport, setViewport] = useState(false);
  const [timeline, setTimeline] = useState(false);
  const value = useMemo(
    () => ({
      viewport: [viewport, setViewport] as const,
      timeline: [timeline, setTimeline] as const,
    }),
    [viewport, timeline],
  );
  return (
    <ChatNavigationContext.Provider value={value}>
      {children}
    </ChatNavigationContext.Provider>
  );
}
