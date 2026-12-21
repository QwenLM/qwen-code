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

export interface AutofixPrWatchesRefreshResult {
  /** True only when every workspace's list request succeeded. */
  ok: boolean;
  /** The first workspace or request error of this attempt, else null. */
  error: string | null;
}

export interface AutofixPrWatchesState {
  /** Each workspace's watches, by `autofixPrWatchesKey`; missing while it
   * loads or when it never succeeded. Failed workspaces keep their previous
   * list. */
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  /** The first workspace that failed, if any. */
  error: string | null;
  /** Workspace keys whose latest list request failed; their retained lists are stale. */
  failedWorkspaceKeys: ReadonlySet<string>;
  /** Error message for each failed workspace key. */
  workspaceErrors: ReadonlyMap<string, string>;
  loaded: boolean;
  /** True while a list request for the current workspace set is in flight. */
  refreshing: boolean;
  /** Epoch ms of the last list sync where every workspace succeeded for the
   * current workspace set; independent of PR updates, watch checks, and
   * session activity. */
  lastSyncedAt: number | null;
  reload: (options?: AutofixPrWatchesReloadOptions) => Promise<void>;
  /** Manual refresh; joins an in-flight list load for the same workspace set
   * instead of issuing a duplicate request. */
  refresh: () => Promise<AutofixPrWatchesRefreshResult>;
}

interface AutofixPrWatchesLoadState {
  key: string;
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  error: string | null;
  failedWorkspaceKeys: ReadonlySet<string>;
  workspaceErrors: ReadonlyMap<string, string>;
  loaded: boolean;
  refreshing: boolean;
  lastSyncedAt: number | null;
}

interface AutofixPrWatchesLoad {
  key: string;
  seq: number;
  promise: Promise<AutofixPrWatchesRefreshResult>;
  resolve: (result: AutofixPrWatchesRefreshResult) => void;
  reject: (reason: unknown) => void;
  hasSuccessor: boolean;
}

function emptyLoadState(key: string): AutofixPrWatchesLoadState {
  return {
    key,
    lists: new Map(),
    error: null,
    failedWorkspaceKeys: new Set(),
    workspaceErrors: new Map(),
    loaded: false,
    refreshing: false,
    lastSyncedAt: null,
  };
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
  const keyRef = useRef(key);
  keyRef.current = key;

  const [loadState, setLoadState] = useState<AutofixPrWatchesLoadState>(() =>
    emptyLoadState(key),
  );
  const state = useMemo(
    () => (loadState.key === key ? loadState : emptyLoadState(key)),
    [key, loadState],
  );
  const seqRef = useRef(0);
  const activeRef = useRef(false);
  const loadRef = useRef<AutofixPrWatchesLoad | null>(null);
  const lastCompletedAtRef = useRef(0);
  const pendingOnVisibleRef = useRef(false);
  const timerRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== 0) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
  }, []);

  const reloadRef = useRef<() => Promise<unknown>>(async () => undefined);

  const scheduleNext = useCallback(
    (delayMs?: number) => {
      clearTimer();
      if (
        !activeRef.current ||
        isDocumentHidden() ||
        loadRef.current !== null
      ) {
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

  const startLoad = useCallback(
    (ids: string[], seq: number): Promise<AutofixPrWatchesRefreshResult> => {
      if (keyRef.current !== key) {
        return Promise.resolve({ ok: false, error: null });
      }
      setLoadState((prev) => {
        const base = prev.key === key ? prev : emptyLoadState(key);
        return { ...base, refreshing: true };
      });
      let firstError: string | null = null;
      let requestLevelBatchFailure = false;
      const nextLists = new Map<string, DaemonAutofixPrWatchList>();
      const failedWorkspaceKeys = new Set<string>();
      const workspaceErrors = new Map<string, string>();

      const batchSelectors =
        batchAvailable &&
        ids.length > 1 &&
        typeof actions.listAutofixPrWatchesBatch === 'function'
          ? ids.map((id) => (id === '' ? (primaryWorkspaceId ?? '') : id))
          : null;
      const canUseBatch =
        batchSelectors !== null && batchSelectors.every((s) => s.length > 0);

      const run = async (): Promise<AutofixPrWatchesRefreshResult> => {
        try {
          if (canUseBatch) {
            try {
              const batch =
                await actions.listAutofixPrWatchesBatch!(batchSelectors);
              ids.forEach((id, idx) => {
                const entry = batch.get(batchSelectors[idx]!);
                if (!entry) {
                  const message =
                    'Missing workspace in autofix-pr watches batch response';
                  firstError ??= message;
                  failedWorkspaceKeys.add(id);
                  workspaceErrors.set(id, message);
                  return;
                }
                if (entry.ok) {
                  nextLists.set(id, entry.list);
                } else {
                  firstError ??= entry.error;
                  failedWorkspaceKeys.add(id);
                  workspaceErrors.set(id, entry.error);
                }
              });
            } catch (err) {
              requestLevelBatchFailure = true;
              const message = err instanceof Error ? err.message : String(err);
              firstError = message;
              for (const id of ids) {
                failedWorkspaceKeys.add(id);
                workspaceErrors.set(id, message);
              }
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
                  const message =
                    err instanceof Error ? err.message : String(err);
                  firstError ??= message;
                  failedWorkspaceKeys.add(id);
                  workspaceErrors.set(id, message);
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
          if (seq !== seqRef.current || keyRef.current !== key) {
            return { ok: false, error: firstError };
          }
          const now = Date.now();
          const ok = firstError === null && !requestLevelBatchFailure;
          setLoadState((prev) => {
            if (seq !== seqRef.current || keyRef.current !== key) return prev;
            const base = prev.key === key ? prev : emptyLoadState(key);
            // On a request-level batch failure (network/503/timeout before any
            // member succeeded), preserve previously loaded lists so badges
            // and the page do not flash empty. On a per-workspace failure, keep
            // that workspace's previous list and replace only the ones that
            // succeeded.
            let lists = base.lists;
            if (!requestLevelBatchFailure) {
              const merged = new Map<string, DaemonAutofixPrWatchList>();
              for (const id of ids) {
                const resolved = nextLists.get(id) ?? base.lists.get(id);
                if (resolved !== undefined) merged.set(id, resolved);
              }
              lists = merged;
            }
            return {
              key,
              lists,
              error: firstError,
              failedWorkspaceKeys,
              workspaceErrors,
              loaded: true,
              refreshing: false,
              lastSyncedAt: ok ? now : base.lastSyncedAt,
            };
          });
          return { ok, error: firstError };
        } finally {
          if (seq === seqRef.current && keyRef.current === key) {
            if (loadRef.current?.seq === seq) {
              loadRef.current = null;
            }
            lastCompletedAtRef.current = Date.now();
            if (activeRef.current) {
              scheduleNext(pollMsRef.current);
            }
          }
        }
      };
      let resolveLoad!: (result: AutofixPrWatchesRefreshResult) => void;
      let rejectLoad!: (reason: unknown) => void;
      const publicPromise = new Promise<AutofixPrWatchesRefreshResult>(
        (resolve, reject) => {
          resolveLoad = resolve;
          rejectLoad = reject;
        },
      );
      const entry: AutofixPrWatchesLoad = {
        key,
        seq,
        promise: publicPromise,
        resolve: resolveLoad,
        reject: rejectLoad,
        hasSuccessor: false,
      };
      const previous = loadRef.current;
      if (previous && previous.key === key) {
        previous.hasSuccessor = true;
        publicPromise.then(previous.resolve, previous.reject);
      }
      loadRef.current = entry;
      run().then(
        (result) => {
          if (!entry.hasSuccessor) entry.resolve(result);
        },
        (error) => {
          if (!entry.hasSuccessor) entry.reject(error);
        },
      );
      return publicPromise;
    },
    [actions, batchAvailable, key, primaryWorkspaceId, scheduleNext],
  );

  const reload = useCallback(
    async (reloadOptions?: AutofixPrWatchesReloadOptions) => {
      if (!enabled || keyRef.current !== key) return;
      if (reloadOptions?.skipIfHidden && isDocumentHidden()) {
        pendingOnVisibleRef.current = true;
        return;
      }
      pendingOnVisibleRef.current = false;
      const seq = ++seqRef.current;
      clearTimer();
      const ids = JSON.parse(key) as string[];
      await startLoad(ids, seq);
    },
    [clearTimer, enabled, key, startLoad],
  );
  reloadRef.current = reload;

  const refresh = useCallback((): Promise<AutofixPrWatchesRefreshResult> => {
    if (!enabled || keyRef.current !== key) {
      return Promise.resolve({ ok: false, error: null });
    }
    const existing = loadRef.current;
    if (existing && existing.key === key) {
      return existing.promise;
    }
    pendingOnVisibleRef.current = false;
    const seq = ++seqRef.current;
    clearTimer();
    const ids = JSON.parse(key) as string[];
    return startLoad(ids, seq);
  }, [clearTimer, enabled, key, startLoad]);

  useEffect(() => {
    if (!enabled) {
      activeRef.current = false;
      pendingOnVisibleRef.current = false;
      clearTimer();
      setLoadState((prev) =>
        prev.key === key && prev.refreshing
          ? { ...prev, refreshing: false }
          : prev,
      );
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
      if (loadRef.current !== null) return;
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
    if (!isDocumentHidden() && loadRef.current === null) {
      void reload();
    }

    return () => {
      activeRef.current = false;
      loadRef.current = null;
      pendingOnVisibleRef.current = false;
      // A load in flight answers no one now.
      seqRef.current += 1;
      clearTimer();
      setLoadState((prev) =>
        prev.key === key && prev.refreshing
          ? { ...prev, refreshing: false }
          : prev,
      );
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [clearTimer, enabled, key, reload, scheduleNext]);

  // When poll cadence changes (e.g. opening/closing PR Watches page), tighten
  // or relax the pending timer without aborting an in-flight load.
  useEffect(() => {
    if (!enabled || !activeRef.current) return;
    if (isDocumentHidden() || loadRef.current !== null) return;
    if (lastCompletedAtRef.current > 0) {
      scheduleNext();
    }
  }, [enabled, pollMs, scheduleNext]);

  return {
    lists: state.lists,
    error: state.error,
    failedWorkspaceKeys: state.failedWorkspaceKeys,
    workspaceErrors: state.workspaceErrors,
    loaded: state.loaded,
    refreshing: state.refreshing,
    lastSyncedAt: state.lastSyncedAt,
    reload,
    refresh,
  };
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
