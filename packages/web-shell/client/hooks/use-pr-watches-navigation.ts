/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import { runGuardedAction } from '../app-guarded-navigation';

/**
 * The PR-link deep-link target and its opener. Opening from a session's PR row
 * carries that PR's URL so the watches page can sort its card first; opening
 * from the navigation rail carries none and leaves the natural order.
 */
export function usePrWatchesNavigation(
  closeMobileDrawer: () => void,
  openFullPage: (view: 'prWatches', page: 'pr-watches') => boolean,
) {
  const [target, setTarget] = useState<string>();
  const [nonce, setNonce] = useState(0);
  const open = useCallback(
    (url?: string) =>
      runGuardedAction(() => {
        if (!openFullPage('prWatches', 'pr-watches')) return false;
        closeMobileDrawer();
        setTarget(url);
        // Re-opening the PR already targeted must still clear the page's
        // filter/query, and an unchanged URL alone cannot signal that.
        if (url) setNonce((n) => n + 1);
        return true;
      }),
    [closeMobileDrawer, openFullPage],
  );
  return { target, nonce, open } as const;
}
