/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildSessionPathname } from './sessionPath';

/**
 * URL helpers for opening the split view (2+ sessions side by side) in its own
 * browser tab. A `?split=<id>,<id>` query tells the app to enter the split view
 * with those sessions on load; the overview opens such a URL with `_blank` so
 * the split lands in a new tab instead of replacing the current one.
 */

const SPLIT_PARAM = 'split';

/**
 * Max sessions shown side by side in the split view. Each pane is a full
 * session (its own SSE + transcript), so this bounds live connections and keeps
 * panes readable. Shared so the overview caps a selection to the same limit
 * before it ever builds a `?split=` URL or opens the in-window split.
 */
export const MAX_SPLIT_PANES = 6;

export type SplitLayoutMode = 'columns' | 'grid';

/**
 * Build an absolute URL that opens the app straight into the split view for the
 * given sessions. Derived from the current location so it inherits the origin
 * and any `?daemon=` query a dev deployment relies on; the trailing
 * `/session/<id>` deep-link is stripped while preserving any deployment base
 * path, so no single session competes with the split.
 */
export function buildSplitUrl(
  sessionIds: readonly string[],
  currentHref: string,
  token?: string,
): string {
  const url = new URL(currentHref);
  url.pathname = buildSessionPathname(url.pathname, undefined);
  url.searchParams.set(SPLIT_PARAM, sessionIds.join(','));
  // Never forward a query credential into the new document's HTTP request.
  // Controlled authentication, when available, is carried only in the fragment.
  for (const key of Array.from(url.searchParams.keys())) {
    if (key.toLowerCase() === 'token') {
      url.searchParams.delete(key);
    }
  }
  // The current tab already stripped the daemon token from its URL, so carry it
  // into the new tab's fragment (never sent to the server / logs) — otherwise a
  // token-auth (`serve --open`) deployment opens the split tab unauthenticated.
  if (token) {
    url.hash = new URLSearchParams({ token }).toString();
  }
  return url.toString();
}

/**
 * Build a shareable split URL safe to copy into the clipboard. Reuses
 * {@link buildSplitUrl} and strips any bearer token from both query parameters
 * and fragment so credentials in the current location can never leak.
 */
export function buildShareableSplitUrl(
  sessionIds: readonly string[],
  currentHref: string,
): string {
  const url = new URL(buildSplitUrl(sessionIds, currentHref));
  if (url.hash) {
    const rawHash = url.hash.slice(1);
    // Hash routers carry their query after the route (`#/session/s1?token=x`),
    // so the whole fragment is not itself a query string: URLSearchParams would
    // key it as `/session/s1?token` and the token check would never match.
    // Strip the routed query separately, and never re-serialize a hash that
    // held no token (benign links stay byte-identical).
    const routeQueryIndex = rawHash.startsWith('/') ? rawHash.indexOf('?') : -1;
    if (routeQueryIndex !== -1) {
      const routeParams = new URLSearchParams(
        rawHash.slice(routeQueryIndex + 1),
      );
      let routeRemoved = false;
      for (const key of Array.from(routeParams.keys())) {
        if (key.toLowerCase() === 'token') {
          routeParams.delete(key);
          routeRemoved = true;
        }
      }
      if (routeRemoved) {
        const rest = routeParams.toString();
        url.hash = `#${rawHash.slice(0, routeQueryIndex)}${
          rest ? `?${rest}` : ''
        }`;
        return url.toString();
      }
    }
    const hashParams = new URLSearchParams(rawHash);
    let removed = false;
    for (const key of Array.from(hashParams.keys())) {
      if (key.toLowerCase() === 'token') {
        hashParams.delete(key);
        removed = true;
      }
    }
    if (removed) {
      const rest = hashParams.toString();
      url.hash = rest ? `#${rest}` : '';
    }
  }
  return url.toString();
}

/** Read the session ids from a `?split=a,b,c` query string (empty when absent). */
export function parseSplitSessionIds(search: string): string[] {
  const raw = new URLSearchParams(search).get(SPLIT_PARAM);
  if (!raw) return [];
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

const SPLIT_STORAGE_KEY = 'qwen-webshell-split-sessions';
const SPLIT_OWNER_KEY = 'qwen-webshell-split-sessions-for';
const SPLIT_LAYOUT_STORAGE_KEY = 'qwen-webshell-split-layout-mode';
const SPLIT_RETURN_TARGET_KEY = 'qwen-webshell-split-return-target';

export type SplitReturnTarget = 'chat' | 'sessions';

/**
 * The daemon target this document is pointed at.
 *
 * `sessionStorage` is partitioned by the PAGE origin, and a `?daemon=` switch
 * changes only the query — so one storage is shared by every target this tab
 * has visited. Tagging the saved set with the target it belongs to is what
 * stops a target change that never passes through `navigateToDaemon` (history
 * Back/Forward, a bookmark, an address-bar edit, a hand-built link) from
 * restoring the previous daemon's session ids into the next one.
 *
 * Deliberately a plain parse rather than `getAllowedDaemonOrigin`: this tags
 * state ownership, it does not decide what to connect to, and importing
 * `config/daemon` here would be circular (it imports `clearSplitSessions`). A
 * tag that does not match the live target drops the set, which is the safe
 * direction — the operator loses a restored split, never gains a foreign one.
 */
function splitOwner(): string {
  try {
    const raw = new URLSearchParams(window.location.search).get('daemon');
    return raw
      ? new URL(raw, window.location.origin).origin
      : window.location.origin;
  } catch {
    return window.location.origin;
  }
}

/**
 * Persist the in-window split's session set so a refresh restores it. Uses
 * `sessionStorage` (not `localStorage`) on purpose: it is scoped per browser
 * tab, so a split opened in its own tab (via {@link buildSplitUrl}) and the
 * in-window split never clobber each other, and a fresh unrelated tab restores
 * nothing. It still survives a refresh of the same tab — the case this fixes.
 */
export function saveSplitSessions(sessions: readonly string[]): void {
  const ids = Array.from(new Set(sessions.filter(Boolean))).slice(
    0,
    MAX_SPLIT_PANES,
  );
  try {
    sessionStorage.setItem(SPLIT_STORAGE_KEY, JSON.stringify(ids));
    sessionStorage.setItem(SPLIT_OWNER_KEY, splitOwner());
  } catch {
    // Private mode / quota / SSR — persistence is best-effort.
  }
}

/**
 * The persisted split session set, or `[]` when absent/unavailable/malformed —
 * and when it was saved for a different daemon target than the live one.
 */
export function loadSplitSessions(): string[] {
  try {
    if (sessionStorage.getItem(SPLIT_OWNER_KEY) !== splitOwner()) return [];
    const raw = sessionStorage.getItem(SPLIT_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      ),
    ).slice(0, MAX_SPLIT_PANES);
  } catch {
    return [];
  }
}

/** Persist where Split View was entered from so Back survives a refresh. */
export function saveSplitReturnTarget(target: SplitReturnTarget): void {
  try {
    sessionStorage.setItem(SPLIT_RETURN_TARGET_KEY, target);
    sessionStorage.setItem(SPLIT_OWNER_KEY, splitOwner());
  } catch {
    // Private mode / quota / SSR — persistence is best-effort.
  }
}

/** Read the persisted return target for the active daemon target, if any. */
export function loadSplitReturnTarget(): SplitReturnTarget | undefined {
  try {
    if (sessionStorage.getItem(SPLIT_OWNER_KEY) !== splitOwner()) {
      return undefined;
    }
    const raw = sessionStorage.getItem(SPLIT_RETURN_TARGET_KEY);
    return raw === 'chat' || raw === 'sessions' ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Forget the persisted split (e.g. when the user leaves the split view). */
export function clearSplitSessions(): void {
  try {
    sessionStorage.removeItem(SPLIT_STORAGE_KEY);
    sessionStorage.removeItem(SPLIT_OWNER_KEY);
    sessionStorage.removeItem(SPLIT_RETURN_TARGET_KEY);
  } catch {
    // best-effort
  }
}

/** Per-tab split layout preference (`columns` by default for compatibility). */
export function loadSplitLayoutMode(): SplitLayoutMode {
  try {
    return sessionStorage.getItem(SPLIT_LAYOUT_STORAGE_KEY) === 'grid'
      ? 'grid'
      : 'columns';
  } catch {
    return 'columns';
  }
}

export function saveSplitLayoutMode(mode: SplitLayoutMode): void {
  try {
    sessionStorage.setItem(SPLIT_LAYOUT_STORAGE_KEY, mode);
  } catch {
    // best-effort
  }
}
