/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../availability-context.js';
import { isDaemonUnavailableError } from '../../availability.js';

/**
 * Attributes a resource's retained `data`/`error` to the workspace the settling
 * request was issued for.
 *
 * `useDaemonResource` keeps the previous payload across a retarget and keeps the
 * previous error when it swallows an unavailability rejection, so neither the
 * payload's own `workspaceCwd` (always present, even on the session read) nor the
 * mere presence of `data` can identify which request produced the current state.
 *
 * `data` and `error` need separate stamps: one shared stamp would either expose
 * the previous workspace's payload as current after a failed retarget, or hide a
 * fresh failure behind a retained payload.
 */
export function useCwdAttributedLoader<T>(
  loader: (cwd?: string) => Promise<T>,
  cwd: string | undefined,
): {
  load: () => Promise<T>;
  isCurrentData: () => boolean;
  isCurrentError: () => boolean;
} {
  const available = useDaemonAvailability() === 'available';
  const controller = useDaemonAvailabilityController();
  const attemptRef = useRef(0);
  const dataCwdRef = useRef<string | undefined>(undefined);
  const errorCwdRef = useRef<string | undefined>(undefined);
  const load = useCallback(async () => {
    const seq = ++attemptRef.current;
    try {
      const value = await loader(cwd);
      if (seq === attemptRef.current) {
        dataCwdRef.current = cwd;
        errorCwdRef.current = undefined;
      }
      return value;
    } catch (error) {
      // Mirror useDaemonResource's swallow branch: it keeps the previous error,
      // so advancing the stamp here would re-attribute that error to this cwd.
      const swallowed =
        isDaemonUnavailableError(error) ||
        !available ||
        (controller != null && controller.getSnapshot() !== 'available');
      if (seq === attemptRef.current && !swallowed) {
        errorCwdRef.current = cwd;
      }
      throw error;
    }
  }, [available, controller, cwd, loader]);
  const isCurrentData = useCallback(() => dataCwdRef.current === cwd, [cwd]);
  const isCurrentError = useCallback(() => errorCwdRef.current === cwd, [cwd]);
  return { load, isCurrentData, isCurrentError };
}
