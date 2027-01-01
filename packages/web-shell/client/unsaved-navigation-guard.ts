/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type NavigationCancel = (reason?: 'busy') => void;
type NavigationGuard = (proceed: () => void, cancel: NavigationCancel) => void;

let activeGuard: NavigationGuard | null = null;
let bypassDepth = 0;
let guardRevision = 0;

export interface NavigationApproval {
  readonly guard: NavigationGuard | null;
  readonly revision: number;
}

export function captureNavigationApproval(): NavigationApproval {
  return { guard: activeGuard, revision: guardRevision };
}

export function invalidateNavigationApproval(): void {
  guardRevision += 1;
}

export function registerUnsavedNavigationGuard(
  guard: NavigationGuard,
): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard === guard) activeGuard = null;
  };
}

export function hasUnsavedNavigationGuard(): boolean {
  return bypassDepth === 0 && activeGuard !== null;
}

function dispatchNavigationWithGuard(
  proceed: () => void,
  cancel: NavigationCancel,
): boolean {
  if (bypassDepth > 0 || !activeGuard) {
    proceed();
    return false;
  }
  activeGuard(proceed, cancel);
  return true;
}

export function runNavigationWithGuard(
  proceed: () => void,
  onCancel?: (reason?: 'busy') => void,
): boolean {
  return dispatchNavigationWithGuard(proceed, (reason) => {
    onCancel?.(reason);
  });
}

export function runNavigationWithGuardAsync<T>(
  proceed: () => T | Promise<T>,
): Promise<T> {
  if (bypassDepth > 0 || !activeGuard) {
    try {
      return Promise.resolve(proceed());
    } catch (error) {
      return Promise.reject(error);
    }
  }
  let settled = false;
  let started = false;
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const completion = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const settleResolve = (value: T): void => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  const settleReject = (reason?: unknown): void => {
    if (settled) return;
    settled = true;
    reject(reason);
  };
  dispatchNavigationWithGuard(
    () => {
      if (settled || started) return;
      started = true;
      let result: T | Promise<T>;
      try {
        result = proceed();
      } catch (error) {
        settleReject(error);
        return;
      }
      Promise.resolve(result).then(settleResolve, settleReject);
    },
    () => {
      if (settled || started) return;
      settled = true;
      reject(new DOMException('Navigation cancelled', 'AbortError'));
    },
  );
  return completion;
}

export function isNavigationApprovalCurrent(
  approval: NavigationApproval,
): boolean {
  return approval.guard === activeGuard && approval.revision === guardRevision;
}

export function runWithNavigationApprovalAsync<T>(
  approval: NavigationApproval,
  proceed: () => T | Promise<T>,
): Promise<T> {
  if (!isNavigationApprovalCurrent(approval)) {
    return runNavigationWithGuardAsync(proceed);
  }
  bypassDepth += 1;
  try {
    return Promise.resolve(proceed());
  } catch (error) {
    return Promise.reject(error);
  } finally {
    bypassDepth -= 1;
  }
}

export function continueGuardedNavigation(proceed: () => void): void {
  bypassDepth += 1;
  try {
    proceed();
  } finally {
    bypassDepth -= 1;
  }
}

export function runGuardedCreateSession<T>(
  proceed: () => Promise<T>,
): Promise<T | false> {
  if (bypassDepth > 0 || !activeGuard) {
    return proceed();
  }
  return runNavigationWithGuardAsync(proceed).catch((error) => {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return false;
    }
    throw error;
  });
}
