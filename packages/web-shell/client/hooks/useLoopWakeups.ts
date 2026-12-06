/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useWorkspaceActions,
  type DaemonLoopWakeup,
} from '@qwen-code/web-shell/daemon-react-sdk';

/**
 * Loop wakeups are minute-scale events; a 30 s poll keeps the next-tick
 * countdown honest without loading the daemon. A visibility/focus change
 * refreshes sooner (debounced) so returning to a tab shows a fresh state.
 */
export const LOOP_WAKEUPS_POLL_MS = 30_000;

const LOOP_WAKEUPS_REFRESH_DEBOUNCE_MS = 1_000;

/** Per-workspace fetch budget, well under the poll interval: a workspace
 * whose fetch hangs must not gate the whole map behind its one request —
 * and must not stretch the effective cadence toward double the interval. A
 * hung fetch degrades to the same per-workspace failure path as a
 * rejection. */
const LOOP_WAKEUPS_FETCH_BUDGET_MS = 10_000;

function withFetchBudget<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('wakeup fetch budget exceeded')),
      LOOP_WAKEUPS_FETCH_BUDGET_MS,
    );
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * The workspace fan-out for the pending loop wakeups: the primary workspace
 * (`undefined` → the unqualified route, requested exactly once), each trusted
 * non-primary registered workspace, and each trusted Live ("Conversations")
 * workspace. Live workspaces are in scope because a Live conversation spawns
 * an ordinary bridge session in its own live-conversation runtime whose
 * bridge lists that session; the workspace-qualified route resolves that
 * runtime (live-conversation workspaces are trusted unconditionally), so a
 * loop armed in a Live session surfaces like any other (R1-5). A live
 * fan-out that fails degrades to an empty list — one workspace failing
 * keeps the others.
 */
export function loopWakeupFanoutIds(
  ordinaryWorkspaces: ReadonlyArray<{
    id: string;
    primary: boolean;
    trusted: boolean;
  }>,
  liveWorkspaces: ReadonlyArray<{ id: string }>,
): Array<string | undefined> {
  return [
    undefined,
    ...ordinaryWorkspaces
      .filter((entry) => !entry.primary && entry.trusted)
      .map((entry) => entry.id),
    ...liveWorkspaces.map((entry) => entry.id),
  ];
}

/**
 * The pending loop wakeups (`/loop`) of the given workspaces' live sessions,
 * keyed by `sessionId`. `undefined` is the primary workspace; one entry per
 * registered (trusted) workspace fans out like the aggregated scheduled-task
 * view.
 *
 * When `enabled` is false the hook issues no requests and reports an empty
 * map — the caller gates it on `experimental.cron`, the same switch that
 * controls the loop tool. One workspace failing keeps the others; a wholly
 * failed poll reports an empty map (the surfaces hide their rows for up to
 * one poll) and the next tick retries. Never rethrows.
 */
export interface LoopWakeupsState {
  wakeups: Map<string, DaemonLoopWakeup>;
  /** Sessions whose wakeup status the daemons could not read on the last
   * poll (the sum of the per-workspace `wakeupsSkipped` counts). > 0 means
   * the map is partial: an unreadable session's row, marker and chip are
   * missing while its loop is still armed. */
  skipped: number;
}

export function useLoopWakeups(
  enabled: boolean,
  workspaceIds: ReadonlyArray<string | undefined>,
): LoopWakeupsState {
  const actions = useWorkspaceActions();
  const [wakeups, setWakeups] = useState<Map<string, DaemonLoopWakeup>>(
    () => new Map(),
  );
  const [skipped, setSkipped] = useState(0);
  const seqRef = useRef(0);
  // Stable across renders that pass an equal list.
  const idsKey = JSON.stringify(workspaceIds.map((id) => id ?? ''));

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    // The JSON round-trip turns the primary's `undefined` into ''; map it
    // back so the action sees the exact contract argument.
    const ids = (JSON.parse(idsKey) as Array<string | undefined>).map((raw) =>
      raw === '' ? undefined : raw,
    );
    let skippedTotal = 0;
    const settled = await Promise.all(
      ids.map(async (id) => {
        try {
          return await withFetchBudget(actions.fetchScheduledTaskWakeups(id));
        } catch {
          // One workspace failing — or hanging past the fetch budget —
          // keeps the others.
          return { wakeups: [] as DaemonLoopWakeup[], skipped: 0 };
        }
      }),
    );
    if (seq !== seqRef.current) return;
    const merged = new Map<string, DaemonLoopWakeup>();
    settled.forEach((entry, i) => {
      const id = ids[i];
      skippedTotal += entry.skipped;
      for (const wakeup of entry.wakeups) {
        // The daemon keys wakeups by session id only; the workspace provenance
        // is attached client-side (same convention as the aggregated
        // scheduled-task list) so a view locked to one workspace can filter.
        merged.set(wakeup.sessionId, {
          ...wakeup,
          ...(id !== undefined ? { workspaceId: id } : {}),
        });
      }
    });
    setWakeups(merged);
    setSkipped(skippedTotal);
  }, [actions, idsKey]);

  useEffect(() => {
    if (!enabled) {
      // Gate off: no requests, empty view.
      seqRef.current += 1;
      setWakeups(new Map());
      setSkipped(0);
      return;
    }
    let cancelled = false;
    let timer = 0;
    let refreshDebounce = 0;
    const run = async () => {
      // run() is the sole owner of the poll timer: clearing the pending one
      // first keeps a refresh (focus/visibility) from forking a second
      // self-re-arming chain — without this, every tab switch adds a
      // permanent parallel poll and every unmount/gate-off leaves one stray
      // fetch per orphaned chain.
      window.clearTimeout(timer);
      timer = 0;
      await reload();
      if (cancelled) return;
      // A hidden document gets no re-arm: the visibilitychange handler
      // restarts the chain within one second of the tab returning, and
      // polling a full fan-out for a badge nobody is looking at is exactly
      // what the sibling useAutofixPrWatches suppresses while hidden.
      if (!document.hidden) {
        timer = window.setTimeout(() => void run(), LOOP_WAKEUPS_POLL_MS);
      }
    };
    const refresh = () => {
      if (cancelled) return;
      window.clearTimeout(refreshDebounce);
      refreshDebounce = window.setTimeout(
        () => void run(),
        LOOP_WAKEUPS_REFRESH_DEBOUNCE_MS,
      );
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    void run();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      // A load in flight answers no one now.
      seqRef.current += 1;
      window.clearTimeout(timer);
      window.clearTimeout(refreshDebounce);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, reload]);

  return { wakeups, skipped };
}
