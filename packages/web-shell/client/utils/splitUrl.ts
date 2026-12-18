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
const MAX_NESTED_PARSE_DEPTH = 4;
const MAX_STRUCTURAL_DEPTH = 8;
const NESTED_VALUE_SYNTAX = /[%?#=&]|^[a-z][a-z\d+.-]*:|^\//i;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** Null rejects a key whose bounded decoding is malformed or over-depth. */
function isTokenParamKey(key: string, depth: number): boolean | null {
  if (key.toLowerCase() === 'token') return true;
  // A raw percent sign with no hex escape is opaque, not a decoding failure.
  if (!/%[\da-f]{2}/i.test(key)) return false;
  if (depth >= MAX_NESTED_PARSE_DEPTH) return null;
  try {
    const decoded = decodeURIComponent(key);
    return decoded === key ? false : isTokenParamKey(decoded, depth + 1);
  } catch {
    return null;
  }
}

/** Remove credentials without serializing untouched, opaque values. */
function sanitizeParams(
  params: URLSearchParams,
  depth: number,
  structuralDepth: number,
): boolean {
  let changed = false;
  for (const key of Array.from(new Set(params.keys()))) {
    if (isTokenParamKey(key, depth) !== false) {
      params.delete(key);
      changed = true;
      continue;
    }
    const original = params.getAll(key);
    const cleaned: string[] = [];
    for (const value of original) {
      const nested = sanitizeNestedValue(value, depth, structuralDepth);
      if (nested === null) {
        params.delete(key);
        changed = true;
        break;
      }
      cleaned.push(nested);
    }
    if (cleaned.length !== original.length) continue;
    if (cleaned.some((value, index) => value !== original[index])) {
      params.delete(key);
      for (const value of cleaned) params.append(key, value);
      changed = true;
    }
  }
  return changed;
}

function sanitizeFragment(
  raw: string,
  depth: number,
  structuralDepth: number,
): string {
  if (
    depth >= MAX_NESTED_PARSE_DEPTH ||
    structuralDepth >= MAX_STRUCTURAL_DEPTH
  ) {
    return '';
  }
  const direct = sanitizeFragmentDirect(raw, depth, structuralDepth);
  if (!/%[\da-f]{2}/i.test(direct)) return direct;
  let decoded: string;
  try {
    decoded = decodeURIComponent(direct);
  } catch {
    return '';
  }
  const cleaned = sanitizeFragment(decoded, depth + 1, structuralDepth);
  // Extra structure after decoding makes a cleaned fragment ambiguous.
  return cleaned === decoded ? direct : '';
}

function sanitizeFragmentDirect(
  raw: string,
  depth: number,
  structuralDepth: number,
): string {
  if (raw.startsWith('//') || (raw.startsWith('/') && raw.includes('#'))) {
    const cleaned = sanitizeUrlReference(raw, depth, structuralDepth);
    if (cleaned === null) return '';
    // The daemon reads the entire hash as bare URLSearchParams too. Do not
    // reserialize that ambiguous URI shape with ordinary query encoding.
    const bare = new URLSearchParams(cleaned);
    if (sanitizeParams(bare, depth, structuralDepth)) return '';
    return cleaned;
  }
  // A hash router has a path before its query, unlike a bare `#token=x` hash.
  if (raw.startsWith('/')) {
    const queryIndex = raw.indexOf('?');
    const params = new URLSearchParams(raw.slice(queryIndex + 1));
    const paramsChanged = sanitizeParams(params, depth, structuralDepth);
    // A later route query can hide an earlier bare `&token=` from the daemon's
    // other fragment grammar. Never preserve only because the query looks safe.
    const bareParams = new URLSearchParams(raw);
    const bareChanged = sanitizeParams(bareParams, depth, structuralDepth);
    if (bareChanged && !paramsChanged) return '';
    if (!paramsChanged) return raw;
    if (queryIndex === -1) return '';
    const rest = params.toString();
    const routed = `${raw.slice(0, queryIndex)}${rest ? `?${rest}` : ''}`;
    if (
      bareChanged &&
      sanitizeParams(new URLSearchParams(routed), depth, structuralDepth)
    ) {
      return '';
    }
    return routed;
  }
  const queryPrefix = raw.startsWith('?') ? '?' : '';
  const params = new URLSearchParams(raw.slice(queryPrefix.length));
  const paramsChanged = sanitizeParams(params, depth, structuralDepth);
  let paramsResult = raw;
  if (paramsChanged) {
    const rest = params.toString();
    paramsResult = rest ? `${queryPrefix}${rest}` : '';
  }
  if (raw.startsWith('?') || (!URL_SCHEME.test(raw) && !/[?#]/.test(raw))) {
    return paramsResult;
  }
  const reference = sanitizeUrlReference(raw, depth, structuralDepth);
  if (reference === null) return '';
  if (
    reference === raw &&
    paramsChanged &&
    (URL_SCHEME.test(raw) || /^[^=]*\//.test(raw))
  ) {
    // A path-like fragment is not a safe opaque parameter string to rewrite.
    return '';
  }
  if (!paramsChanged || reference === raw) {
    return paramsChanged ? paramsResult : reference;
  }
  // The grammars disagree: accept the reference result only when a bare-param
  // pass is also clean. A further change means the interpretation is ambiguous.
  const referenceParams = new URLSearchParams(reference);
  return sanitizeParams(referenceParams, depth, structuralDepth)
    ? ''
    : reference;
}

function sanitizeUrlReference(
  value: string,
  depth: number,
  structuralDepth: number,
): string | null {
  if (structuralDepth >= MAX_STRUCTURAL_DEPTH) return null;
  let url: URL;
  try {
    url = new URL(value, 'https://split.invalid/base/');
  } catch {
    return null;
  }
  const rawHash = url.hash.slice(1);
  const searchChanged = sanitizeParams(
    url.searchParams,
    depth,
    structuralDepth + 1,
  );
  const cleanHash = rawHash
    ? sanitizeFragment(rawHash, depth, structuralDepth + 1)
    : rawHash;
  if (!searchChanged && cleanHash === rawHash) return value;
  const boundary = value.search(/[?#]/);
  const prefix = boundary === -1 ? value : value.slice(0, boundary);
  return `${prefix}${url.search}${cleanHash ? `#${cleanHash}` : ''}`;
}

/** A null result drops the containing parameter when parsing is not safe. */
function sanitizeNestedValue(
  value: string,
  depth: number,
  structuralDepth: number,
): string | null {
  if (!NESTED_VALUE_SYNTAX.test(value)) return value;
  if (
    depth >= MAX_NESTED_PARSE_DEPTH ||
    structuralDepth >= MAX_STRUCTURAL_DEPTH
  ) {
    return null;
  }

  // Parse ordinary URLs before decoding their individual percent escapes;
  // otherwise a normal `/a%20b` path would turn into an extra encoding layer.
  const boundary = value.search(/[?#]/);
  let directlyStructured = false;
  let direct: string | null = value;
  if (value.startsWith('#')) {
    directlyStructured = true;
    direct = `#${sanitizeFragment(value.slice(1), depth, structuralDepth + 1)}`;
  } else if (URL_SCHEME.test(value) || value.includes('/') || boundary !== -1) {
    directlyStructured = true;
    // Nested slash routes use the daemon's bare-fragment grammar too.
    // Requiring a literal `?` would forward the credential in `next`.
    let pathname: string;
    try {
      pathname = new URL(value, 'https://split.invalid/').pathname;
    } catch {
      return null;
    }
    const barePathname = pathname.replace(/^\/+/, '');
    if (pathname.includes('=') || /%3d/i.test(pathname)) {
      const pathForms = [pathname, barePathname].filter(Boolean);
      if (
        pathForms.some(
          (path) =>
            sanitizeFragmentDirect(path, depth, structuralDepth + 1) === '',
        )
      ) {
        return null;
      }
    }
    direct = sanitizeUrlReference(value, depth, structuralDepth + 1);
  } else if (/[=&]/.test(value)) {
    directlyStructured = true;
    const params = new URLSearchParams(value);
    direct = sanitizeParams(params, depth, structuralDepth + 1)
      ? params.toString()
      : value;
  }
  if (direct === null) return null;

  if (!/%[\da-f]{2}/i.test(direct)) return direct;
  let decoded: string;
  try {
    decoded = decodeURIComponent(direct);
  } catch {
    return null;
  }
  const cleaned = sanitizeNestedValue(decoded, depth + 1, structuralDepth);
  if (cleaned === null) return null;
  if (cleaned === decoded) return direct;
  // A partially structured value with ambiguous encoding is safer to drop;
  // wholly encoded values retain their original number of encoding layers.
  return directlyStructured ? null : encodeURIComponent(cleaned);
}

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
  // Credentials must not enter the new document request, including inside a
  // nested callback URL. Set our controlled split value only after sanitizing.
  sanitizeParams(url.searchParams, 0, 0);
  url.searchParams.set(SPLIT_PARAM, sessionIds.join(','));
  // The current tab already stripped the daemon token from its URL, so carry a
  // controlled token into the new fragment, never the server request or logs.
  if (token) {
    url.hash = new URLSearchParams({ token }).toString();
  } else if (url.hash) {
    const rawHash = url.hash.slice(1);
    const cleanHash = sanitizeFragment(rawHash, 0, 0);
    if (cleanHash !== rawHash) url.hash = cleanHash ? `#${cleanHash}` : '';
  }
  return url.toString();
}

/** Build a split URL with no bearer token in its query or fragment. */
export function buildShareableSplitUrl(
  sessionIds: readonly string[],
  currentHref: string,
): string {
  return buildSplitUrl(sessionIds, currentHref);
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
