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
  const dataStampRef = useRef<
    | { cwd: string | undefined; loader: (cwd?: string) => Promise<T> }
    | undefined
  >(undefined);
  const errorStampRef = useRef<
    | { cwd: string | undefined; loader: (cwd?: string) => Promise<T> }
    | undefined
  >(undefined);
  const load = useCallback(async () => {
    const seq = ++attemptRef.current;
    try {
      const value = await loader(cwd);
      if (seq === attemptRef.current) {
        dataStampRef.current = { cwd, loader };
        errorStampRef.current = undefined;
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
        errorStampRef.current = { cwd, loader };
      }
      throw error;
    }
  }, [available, controller, cwd, loader]);
  const isCurrentData = useCallback(
    () =>
      dataStampRef.current !== undefined &&
      dataStampRef.current.cwd === cwd &&
      dataStampRef.current.loader === loader,
    [cwd, loader],
  );
  const isCurrentError = useCallback(
    () =>
      errorStampRef.current !== undefined &&
      errorStampRef.current.cwd === cwd &&
      errorStampRef.current.loader === loader,
    [cwd, loader],
  );
  return { load, isCurrentData, isCurrentError };
}
