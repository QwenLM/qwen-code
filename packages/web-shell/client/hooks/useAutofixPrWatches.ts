/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useWorkspaceActions,
  type DaemonAutofixPrWatchList,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  indexAutofixPrWatches,
  type IndexedAutofixPrWatch,
} from '../utils/autofixPrWatches';

/** Fast cadence while the PR Watches or Scheduled Tasks page is visible. */
export const AUTOFIX_PR_WATCHES_RELOAD_MS = 15_000;
/**
 * Slower ambient cadence for sidebar/hover badges while chatting elsewhere.
 * The daemon's watch-cache ceiling is sized against this value
 * (`AUTOFIX_PR_WATCHES_CACHE_TTL_MS` in
 * `packages/cli/src/serve/routes/autofix-pr-watches.ts`). This hook is browser
 * code, so cli's composite TypeScript program must not list it; that route's
 * parity arm reads these exported literals from source instead and fails when
 * either cadence or the ceiling relation drifts.
 */
export const AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS = 60_000;

/** The key a workspace's list is under: its id, or '' for the primary. */
export function autofixPrWatchesKey(workspaceId: string | undefined): string {
  return workspaceId ?? '';
}

export interface UseAutofixPrWatchesOptions {
  /** Use the fast 15s cadence (e.g. while PR Watches or Scheduled Tasks is shown).
   * Defaults to true for standalone callers. */
  activeView?: boolean;
  /** Use `POST /autofix-pr/watches` when the daemon advertises
   * `autofix_pr_watches_batch` and multiple workspaces are polled. */
  batchAvailable?: boolean;
  /** Concrete workspace id for the primary (`undefined`) slot so batch calls
   * send explicit workspace selectors without implicit primary fallback. */
  primaryWorkspaceId?: string;
}

export interface AutofixPrWatchesReloadOptions {
  /** Defer the reload until the tab becomes visible again when `document.hidden`. */
  skipIfHidden?: boolean;
}

export interface AutofixPrWatchesState {
  /** Each workspace's watches, by `autofixPrWatchesKey`; missing while it
   * loads or when it failed. */
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  /** The first workspace that failed, if any. */
  error: string | null;
  loaded: boolean;
  reload: (options?: AutofixPrWatchesReloadOptions) => Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

/**
 * The `/autofix-pr` watches of the given workspaces (`undefined` is the
 * primary), polled while `enabled` and the browser tab is visible. One
 * workspace failing keeps the others.
 */
export function useAutofixPrWatches(
  enabled: boolean,
  workspaceIds: ReadonlyArray<string | undefined>,
  options?: UseAutofixPrWatchesOptions,
): AutofixPrWatchesState {
  const actions = useWorkspaceActions();
  const [lists, setLists] = useState<
    ReadonlyMap<string, DaemonAutofixPrWatchList>
  >(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const seqRef = useRef(0);
  const activeRef = useRef(false);
  const inFlightRef = useRef(false);
  const lastCompletedAtRef = useRef(0);
  const pendingOnVisibleRef = useRef(false);
  const timerRef = useRef(0);

  const activeView = options?.activeView ?? true;
  const batchAvailable = options?.batchAvailable === true;
  const primaryWorkspaceId = options?.primaryWorkspaceId;
  const pollMs = activeView
    ? AUTOFIX_PR_WATCHES_RELOAD_MS
    : AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS;
  const pollMsRef = useRef(pollMs);
  pollMsRef.current = pollMs;

  // Stable across renders that pass an equal list.
  const key = JSON.stringify(workspaceIds.map(autofixPrWatchesKey));

  const clearTimer = useCallback(() => {
    if (timerRef.current !== 0) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
  }, []);

  const reloadRef = useRef<() => Promise<void>>(async () => undefined);

  const scheduleNext = useCallback(
    (delayMs?: number) => {
      clearTimer();
      if (!activeRef.current || isDocumentHidden() || inFlightRef.current) {
        return;
      }
      const elapsed = Math.max(0, Date.now() - lastCompletedAtRef.current);
      const wait =
        delayMs !== undefined
          ? Math.max(0, delayMs)
          : lastCompletedAtRef.current > 0
            ? Math.max(0, pollMsRef.current - elapsed)
            : pollMsRef.current;
      if (wait === 0) {
        void reloadRef.current();
        return;
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = 0;
        if (!activeRef.current || isDocumentHidden()) return;
        void reloadRef.current();
      }, wait);
    },
    [clearTimer],
  );

  const reload = useCallback(
    async (reloadOptions?: AutofixPrWatchesReloadOptions) => {
      if (!enabled) return;
      if (reloadOptions?.skipIfHidden && isDocumentHidden()) {
        pendingOnVisibleRef.current = true;
        return;
      }
      pendingOnVisibleRef.current = false;
      const seq = ++seqRef.current;
      clearTimer();
      inFlightRef.current = true;
      const ids = JSON.parse(key) as string[];
      let firstError: string | null = null;
      let requestLevelBatchFailure = false;
      const nextLists = new Map<string, DaemonAutofixPrWatchList>();

      const batchSelectors =
        batchAvailable &&
        ids.length > 1 &&
        typeof actions.listAutofixPrWatchesBatch === 'function'
          ? ids.map((id) => (id === '' ? (primaryWorkspaceId ?? '') : id))
          : null;
      const canUseBatch =
        batchSelectors !== null && batchSelectors.every((s) => s.length > 0);

      try {
        if (canUseBatch) {
          try {
            const batch =
              await actions.listAutofixPrWatchesBatch!(batchSelectors);
            ids.forEach((id, idx) => {
              const entry = batch.get(batchSelectors[idx]!);
              if (!entry) {
                firstError ??=
                  'Missing workspace in autofix-pr watches batch response';
                return;
              }
              if (entry.ok) {
                nextLists.set(id, entry.list);
              } else {
                firstError ??= entry.error;
              }
            });
          } catch (err) {
            requestLevelBatchFailure = true;
            firstError = err instanceof Error ? err.message : String(err);
          }
        } else {
          const results = await Promise.all(
            ids.map(async (id) => {
              try {
                return [
                  id,
                  await actions.listAutofixPrWatches(
                    id === '' ? undefined : id,
                  ),
                ] as const;
              } catch (err) {
                firstError ??= err instanceof Error ? err.message : String(err);
                return null;
              }
            }),
          );
          for (const entry of results) {
            if (entry !== null) {
              nextLists.set(entry[0], entry[1]);
            }
          }
        }
        if (seq !== seqRef.current) return;
        // On a request-level batch failure (network/503/timeout before any
        // member succeeded), preserve previously loaded lists so badges and the
        // page do not flash empty while surfacing the error.
        if (!requestLevelBatchFailure) {
          setLists(nextLists);
        }
        setError(firstError);
        setLoaded(true);
      } finally {
        if (seq === seqRef.current) {
          inFlightRef.current = false;
          lastCompletedAtRef.current = Date.now();
          if (activeRef.current) {
            scheduleNext(pollMsRef.current);
          }
        }
      }
    },
    [
      actions,
      batchAvailable,
      clearTimer,
      enabled,
      key,
      primaryWorkspaceId,
      scheduleNext,
    ],
  );
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled) {
      activeRef.current = false;
      pendingOnVisibleRef.current = false;
      clearTimer();
      return;
    }
    activeRef.current = true;
    lastCompletedAtRef.current = 0;

    const onVisibilityChange = () => {
      if (!activeRef.current) return;
      if (isDocumentHidden()) {
        clearTimer();
        return;
      }
      if (inFlightRef.current) return;
      if (lastCompletedAtRef.current === 0 || pendingOnVisibleRef.current) {
        pendingOnVisibleRef.current = false;
        void reloadRef.current();
      } else {
        scheduleNext();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (!isDocumentHidden() && !inFlightRef.current) {
      void reload();
    }

    return () => {
      activeRef.current = false;
      inFlightRef.current = false;
      pendingOnVisibleRef.current = false;
      // A load in flight answers no one now.
      seqRef.current += 1;
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [clearTimer, enabled, reload, scheduleNext]);

  // When poll cadence changes (e.g. opening/closing PR Watches page), tighten
  // or relax the pending timer without aborting an in-flight load.
  useEffect(() => {
    if (!enabled || !activeRef.current) return;
    if (isDocumentHidden() || inFlightRef.current) return;
    if (lastCompletedAtRef.current > 0) {
      scheduleNext();
    }
  }, [enabled, pollMs, scheduleNext]);

  return { lists, error, loaded, reload };
}

export interface SharedAutofixPrWatchesResult {
  workspaceIds: ReadonlyArray<string | undefined>;
  watches: AutofixPrWatchesState;
  watchIndex: ReadonlyMap<string, IndexedAutofixPrWatch>;
}

/**
 * Shared root-level `/autofix-pr` watch polling and clone-deduplicated index
 * for the operable workspaces in the Web Shell.
 */
export function useSharedAutofixPrWatches(
  enabled: boolean,
  operableWorkspaces: ReadonlyArray<{
    id: string;
    cwd: string;
    primary: boolean;
  }>,
  fallbackPrimaryCwd: string | undefined,
  options: { activeView: boolean; batchAvailable: boolean },
): SharedAutofixPrWatchesResult {
  const workspaceIds = useMemo(
    () =>
      operableWorkspaces.length > 0
        ? operableWorkspaces.map((ws) => (ws.primary ? undefined : ws.id))
        : [undefined],
    [operableWorkspaces],
  );
  const primaryWorkspaceId = useMemo(
    () => operableWorkspaces.find((ws) => ws.primary)?.id,
    [operableWorkspaces],
  );
  const watches = useAutofixPrWatches(enabled, workspaceIds, {
    activeView: options.activeView,
    batchAvailable: options.batchAvailable,
    primaryWorkspaceId,
  });
  const watchIndex = useMemo(() => {
    const cwdByKey = new Map<string, string>();
    workspaceIds.forEach((id, index) => {
      const cwd =
        operableWorkspaces[index]?.cwd ??
        (id === undefined ? fallbackPrimaryCwd : undefined);
      if (cwd) cwdByKey.set(autofixPrWatchesKey(id), cwd);
    });
    return indexAutofixPrWatches(watches.lists, cwdByKey);
  }, [fallbackPrimaryCwd, operableWorkspaces, watches.lists, workspaceIds]);

  return { workspaceIds, watches, watchIndex };
}
