/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type NavigationGuard = (proceed: () => void) => void;

let activeGuard: NavigationGuard | null = null;
let bypassDepth = 0;

export function registerUnsavedNavigationGuard(
  guard: NavigationGuard,
): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard === guard) activeGuard = null;
  };
}

export function runNavigationWithGuard(proceed: () => void): boolean {
  if (bypassDepth > 0 || !activeGuard) {
    proceed();
    return false;
  }
  activeGuard(proceed);
  return true;
}

export function continueGuardedNavigation(proceed: () => void): void {
  bypassDepth += 1;
  try {
    proceed();
  } finally {
    bypassDepth -= 1;
  }
}
