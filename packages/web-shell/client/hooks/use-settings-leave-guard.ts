/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';

export type SettingsLeaveGuard = ((
  action: () => void,
  onCancel?: () => void,
  onDispose?: () => void,
) => void) & {
  withdraw?: (action: () => void) => void;
};
const SETTINGS_GUARD_CANCEL = 'settings_leave_guard_cancelled';
export function createSettingsGuardCancelError(): DOMException {
  return Object.assign(
    new DOMException('New session start cancelled', 'AbortError'),
    { reason: SETTINGS_GUARD_CANCEL },
  );
}
export function isSettingsGuardCancelError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    error.name === 'AbortError' &&
    'reason' in error &&
    (error as { reason?: unknown }).reason === SETTINGS_GUARD_CANCEL
  );
}

export function useSettingsLeaveGuard(activePanel: string | null) {
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const guardRef = useRef<SettingsLeaveGuard | null>(null);
  const runningRef = useRef(false);
  const pendingCancelsRef = useRef(new Set<() => void>());
  const registerCloseGuard = useCallback((guard: SettingsLeaveGuard | null) => {
    guardRef.current = guard;
    if (!guard) {
      for (const cancel of pendingCancelsRef.current) cancel();
      pendingCancelsRef.current.clear();
    }
  }, []);
  const guardLeave = useCallback(
    (action: () => void, onCancel?: () => void, onDispose?: () => void) => {
      if (runningRef.current) {
        action();
        return () => {};
      }
      const guard = guardRef.current;
      if (activePanelRef.current !== 'settings' || !guard) {
        action();
        return () => {};
      }
      const run = () => {
        runningRef.current = true;
        try {
          action();
        } finally {
          runningRef.current = false;
        }
      };
      guard(run, onCancel, onDispose);
      return () => guard.withdraw?.(run);
    },
    [],
  );
  const runOrBlock = useCallback(
    <T>(
      action: () => T,
      blocked: T,
      blockedError?: unknown,
    ): T | Promise<Awaited<T>> => {
      if (activePanelRef.current !== 'settings' || !guardRef.current) {
        return action();
      }
      return new Promise<Awaited<T>>((resolve, reject) => {
        const resolveBlocked = () => {
          if (blockedError !== undefined) reject(blockedError);
          else resolve(blocked as Awaited<T>);
        };
        pendingCancelsRef.current.add(resolveBlocked);
        guardLeave(
          () => {
            pendingCancelsRef.current.delete(resolveBlocked);
            try {
              Promise.resolve(action()).then(
                (value) => resolve(value as Awaited<T>),
                reject,
              );
            } catch (error) {
              reject(error);
            }
          },
          () => {
            pendingCancelsRef.current.delete(resolveBlocked);
            resolveBlocked();
          },
        );
      });
    },
    [guardLeave],
  );
  const runPanelChange = useCallback(
    (nextPanel: string | null, action: () => void, onCancel?: () => void) => {
      if (activePanelRef.current === 'settings' && nextPanel !== 'settings') {
        return guardLeave(action, onCancel);
      }
      action();
      return () => {};
    },
    [guardLeave],
  );
  return { registerCloseGuard, guardLeave, runOrBlock, runPanelChange };
}
