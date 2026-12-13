/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';

/**
 * The PR-link deep-link target and its opener. Opening from a session's PR row
 * carries that PR's URL so the watches page can sort its card first; opening
 * from the navigation rail carries none and leaves the natural order.
 */
export function usePrWatchesNavigation(
  closeMobileDrawer: () => void,
  openFullPage: (view: 'prWatches', page: 'pr-watches') => void,
) {
  const [target, setTarget] = useState<string>();
  const open = useCallback(
    (url?: string) => {
      closeMobileDrawer();
      setTarget(url);
      openFullPage('prWatches', 'pr-watches');
    },
    [closeMobileDrawer, openFullPage],
  );
  return { target, open } as const;
}
