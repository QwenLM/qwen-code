/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonPrWatchDiagnosticEntry,
  DaemonPrWatchDiagnosticsSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { canonicalizeAutofixPrKey } from '../../utils/autofixPrWatches';

export function normalizeWatchDiagnosticKey(key: string): string {
  return canonicalizeAutofixPrKey(key) ?? key.trim().toLowerCase();
}

export interface WatchRefreshControls {
  refresh?: () => Promise<{ ok: boolean; error: string | null }>;
  reload: () => Promise<void>;
}

/**
 * A successful watch-list refresh updates `lastSyncedAt`, which triggers the
 * diagnostics hook through its reload signal. Only refresh diagnostics here
 * when that signal will not change (a failed refresh or a reload-only source).
 */
export async function refreshWatchesWithDiagnostics(
  watches: WatchRefreshControls,
  reloadDiagnostics: () => Promise<void>,
): Promise<void> {
  if (watches.refresh) {
    const result = await watches.refresh();
    if (!result.ok) await reloadDiagnostics();
    return;
  }
  await watches.reload();
  await reloadDiagnostics();
}

export function hasUnconfirmedWatchChecks(
  entry: DaemonPrWatchDiagnosticEntry,
): boolean {
  return (
    entry.eval?.checksPending === true ||
    entry.eval?.awaitingBaseline === 'checks'
  );
}

export function hasWatchDiagnosticIssue(
  entry: DaemonPrWatchDiagnosticEntry,
): boolean {
  return entry.pendingCount > 0 || hasUnconfirmedWatchChecks(entry);
}

export interface WatchDiagnosticsSummaryView {
  hasIssues: boolean;
  pendingEvents: number;
  checksUnconfirmed: number;
  fileProblems: number;
  unavailable: boolean;
  truncated: boolean;
  entries: DaemonPrWatchDiagnosticEntry[];
  byKey: ReadonlyMap<string, DaemonPrWatchDiagnosticEntry>;
}

export function summarizeWatchDiagnostics(
  snapshot: DaemonPrWatchDiagnosticsSnapshot | null | undefined,
): WatchDiagnosticsSummaryView {
  const byKey = new Map<string, DaemonPrWatchDiagnosticEntry>();
  const entries: DaemonPrWatchDiagnosticEntry[] = [];
  let pendingEvents = 0;
  let checksUnconfirmed = 0;
  for (const entry of snapshot?.watches ?? []) {
    byKey.set(normalizeWatchDiagnosticKey(entry.key), entry);
    pendingEvents += Math.max(0, entry.pendingCount);
    const unconfirmed = hasUnconfirmedWatchChecks(entry);
    if (unconfirmed) checksUnconfirmed += 1;
    if (entry.pendingCount > 0 || unconfirmed) entries.push(entry);
  }
  const fileProblems =
    (snapshot?.unreadableCount ?? 0) + (snapshot?.invalidCount ?? 0);
  const unavailable = snapshot?.unavailable === true;
  const truncated = snapshot?.truncated === true;
  return {
    hasIssues:
      unavailable ||
      truncated ||
      fileProblems > 0 ||
      pendingEvents > 0 ||
      checksUnconfirmed > 0,
    pendingEvents,
    checksUnconfirmed,
    fileProblems,
    unavailable,
    truncated,
    entries,
    byKey,
  };
}
