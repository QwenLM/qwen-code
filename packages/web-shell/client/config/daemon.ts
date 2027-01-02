import { buildSessionPathname } from '../utils/sessionPath';
import { clearSplitSessions } from '../utils/splitUrl';

export function getDaemonBaseUrl(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const raw = new URLSearchParams(window.location.search).get('daemon') || '';
  if (!raw) return '';
  return getAllowedDaemonOrigin(raw);
}

/**
 * Repeated `?fanout=` values validated into daemon origins. Fanout params
 * name the hosts this page connects to simultaneously (multi-daemon view,
 * #13727): the served CSP covers exactly the `daemon` + `fanout` set, so a
 * focused-host switch inside that set never reloads the document. The page
 * origin is dropped — `'self'` already covers it.
 */
export function getFanoutOrigins(): string[] {
  if (typeof window === 'undefined') return [];
  const seen = new Set<string>();
  for (const raw of new URLSearchParams(window.location.search).getAll(
    'fanout',
  )) {
    const origin = getAllowedDaemonOrigin(raw);
    if (origin && origin !== window.location.origin) seen.add(origin);
  }
  return [...seen];
}

/**
 * Point the URL's `fanout` params at exactly `origins`, preserving every
 * other param. `replaceState` only: this cannot widen the CURRENT document's
 * CSP (the header is fixed at load) — it keeps the NEXT load in sync, so the
 * host set stays covered without a reload. A newly-connected host therefore
 * navigates once before it can be used; every switch after that is in-app.
 */
export function syncFanoutParams(origins: readonly string[]): void {
  if (typeof window === 'undefined') return;
  const seen = new Set(
    origins.filter((origin) => origin !== window.location.origin),
  );
  const url = new URL(window.location.href);
  const current = new Set(url.searchParams.getAll('fanout'));
  if (
    current.size === seen.size &&
    [...seen].every((origin) => current.has(origin))
  ) {
    return;
  }
  url.searchParams.delete('fanout');
  for (const origin of seen) url.searchParams.append('fanout', origin);
  window.history.replaceState(window.history.state, '', url);
}

function isIpv4LoopbackHostname(hostname: string): boolean {
  const ipv4 = hostname.split('.');
  return (
    ipv4.length === 4 &&
    ipv4[0] === '127' &&
    ipv4.slice(1).every((part) => /^\d+$/u.test(part) && Number(part) <= 255)
  );
}

export function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    isIpv4LoopbackHostname(hostname)
  );
}

const PREVIEW_LOOPBACK_HOST_ALIASES = new Set([
  '0.0.0.0',
  '[::1]',
  'host.docker.internal',
  'ip6-localhost',
  'ip6-loopback',
  'localhost',
  'localhost.localdomain',
  'localhost4',
  'localhost4.localdomain4',
  'localhost6',
  'localhost6.localdomain6',
]);

export function isLoopbackPreviewHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/u, '');
  return (
    PREVIEW_LOOPBACK_HOST_ALIASES.has(host) ||
    host === '::1' ||
    host.endsWith('.localhost') ||
    isIpv4LoopbackHostname(host)
  );
}

/**
 * Whether host-local affordances are safe to offer here: true only when this
 * page was served from a loopback host AND the shell is not pointed at a
 * different daemon origin. Deliberately narrower than "the browser and the
 * daemon are on the same machine": it is the same-origin form of that question.
 * A remote browser reaching a forwarded loopback daemon is excluded because its
 * page host is not loopback, and an explicit `?daemon=` naming another origin
 * is treated as remote even when that origin is loopback too — the shell cannot
 * prove a same-machine pair from a different origin.
 */
export function isLocalDaemon(): boolean {
  if (typeof window === 'undefined') return false;
  const base = getDaemonBaseUrl();
  if (base && base !== window.location.origin) return false;
  return isLoopbackHostname(window.location.hostname);
}

/**
 * Whether the connected daemon is the page's own origin. This gates the
 * browser-local file bridge: widening `?daemon=` past loopback made a
 * cross-origin target reachable for every consumer, and handing a client
 * directory to a remote daemon contradicts the bridge's "files stay on your
 * computer" promise. Keyed on the daemon's identity relative to the page —
 * never on loopback-ness — so the documented same-origin SSH-tunnel
 * deployment keeps working.
 */
export function isPageOriginDaemon(baseUrl: string | undefined): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      new URL(baseUrl || window.location.origin, window.location.origin)
        .origin === window.location.origin
    );
  } catch {
    return false;
  }
}

export function isAuditUnavailableStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 503;
}

const cachedDaemonTokens = new Map<string, string>();
const memoryDaemonTokens = new Map<string, string>();
const DAEMON_AUTH_MESSAGE_TYPE = 'qwen-daemon-auth';
const DEFAULT_TOKEN_MESSAGE_TIMEOUT_MS = 2500;
const DAEMON_TOKEN_STORAGE_KEY = 'qwen-daemon-token';
const TEAM_SETUP_TOKEN_STORAGE_KEY = 'qwen-team-setup-token';

function daemonTokenStorageKey(baseUrl?: string): string {
  // Total by contract: callers include the boot path, and the module must
  // degrade rather than throw. An opaque-origin document (file://, srcdoc,
  // about:blank) has origin 'null' and window.location.href is not a usable
  // base; a window-less caller has no location at all. Both fall back to the
  // single (page-origin) key, which is the pre-persistence behavior.
  if (typeof window === 'undefined') return DAEMON_TOKEN_STORAGE_KEY;
  try {
    const pageOrigin = new URL(window.location.href).origin;
    // baseUrl / getDaemonBaseUrl() are absolute origins by construction (see
    // getAllowedDaemonOrigin), so no base argument is needed here.
    const daemonOrigin = new URL(baseUrl || getDaemonBaseUrl() || pageOrigin)
      .origin;
    return daemonOrigin === pageOrigin
      ? DAEMON_TOKEN_STORAGE_KEY
      : `${DAEMON_TOKEN_STORAGE_KEY}:${daemonOrigin}`;
  } catch {
    return DAEMON_TOKEN_STORAGE_KEY;
  }
}

// sessionStorage access can throw (privacy modes, storage-disabled
// embeds); the token flow must degrade to the pre-persistence behavior
// rather than break page load.
function readStoredDaemonToken(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) || undefined;
  } catch {
    return undefined;
  }
}

export function persistDaemonToken(token: string, baseUrl?: string): void {
  const key = daemonTokenStorageKey(baseUrl);
  memoryDaemonTokens.delete(key);
  if (!token) {
    cachedDaemonTokens.delete(key);
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Storage unavailable; the in-memory copy is already cleared.
    }
    return;
  }
  cachedDaemonTokens.set(key, token);
  try {
    window.sessionStorage.setItem(key, token);
  } catch {
    // Storage unavailable — the token still works for this load via the
    // in-memory cache; a refresh will lose it, matching the old behavior.
  }
}

export function setMemoryDaemonToken(
  token: string | undefined,
  baseUrl?: string,
): void {
  const key = daemonTokenStorageKey(baseUrl);
  if (token) memoryDaemonTokens.set(key, token);
  else memoryDaemonTokens.delete(key);
}

export function getTeamSetupToken(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return (
      window.sessionStorage.getItem(TEAM_SETUP_TOKEN_STORAGE_KEY) || undefined
    );
  } catch {
    return undefined;
  }
}

export function persistTeamSetupToken(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(TEAM_SETUP_TOKEN_STORAGE_KEY, token);
  } catch {
    // Storage unavailable; the URL token still reaches this boot.
  }
}

export function clearTeamSetupToken(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(TEAM_SETUP_TOKEN_STORAGE_KEY);
  } catch {
    // Storage unavailable; there is no persisted copy to clear.
  }
}

/**
 * The one parse of the URL token grammar: `#token=` (preferred — unlike a
 * query param it is never sent to the server, so it stays out of access logs
 * and Referer headers; this is what `qwen serve --open` uses) with `?token=`
 * as legacy fallback (the dev launcher, hand-built URLs). Shared by
 * `getDaemonToken()` (which caches and persists the result) and
 * `hasReloadSurvivableDaemonToken()` (which must not touch the cache), so the
 * accepted spellings can never drift apart.
 */
export function readTokenFromLocation(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const fromHash = new URLSearchParams(
    window.location.hash.replace(/^#/, ''),
  ).get('token');
  return (
    fromHash ||
    new URLSearchParams(window.location.search).get('token') ||
    undefined
  );
}

/**
 * Whether a fresh load of this page could still authenticate: a token in the
 * URL or in the per-tab persisted copy survives a reload. Retry affordances
 * that reload the page must check this first — when the token lives only in
 * this module's memory (URL stripped at boot, persist threw), a reload
 * strands the shell unauthenticated. Must not consult `getDaemonToken()`:
 * its in-memory cache always reports a token after boot.
 */
export function hasReloadSurvivableDaemonToken(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    readTokenFromLocation() !== undefined ||
    readStoredDaemonToken(daemonTokenStorageKey()) !== undefined
  );
}

export function getDaemonToken(baseUrl?: string): string | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const key = daemonTokenStorageKey(baseUrl);
  const memory = memoryDaemonTokens.get(key);
  if (memory) return memory;
  const cached = cachedDaemonTokens.get(key);
  if (cached) return cached;
  const fromUrl =
    key === daemonTokenStorageKey() ? readTokenFromLocation() : undefined;
  if (fromUrl) {
    // Persist per-tab so the token survives navigations that do not carry it.
    // sessionStorage (not localStorage) keeps the token scoped to this tab and
    // cleared when the tab closes.
    persistDaemonToken(fromUrl, baseUrl);
    return fromUrl;
  }
  // Refresh path: the URL was already cleaned on the first load — fall
  // back to the per-tab persisted copy.
  const stored = readStoredDaemonToken(key);
  if (stored) cachedDaemonTokens.set(key, stored);
  return stored;
}

export function waitForDaemonTokenMessage(
  timeoutMs = DEFAULT_TOKEN_MESSAGE_TIMEOUT_MS,
): Promise<string | undefined> {
  if (typeof window === 'undefined' || window.parent === window) {
    return Promise.resolve(undefined);
  }
  const key = daemonTokenStorageKey();
  if (key !== DAEMON_TOKEN_STORAGE_KEY) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (token: string | undefined): void => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      if (token) cachedDaemonTokens.set(key, token);
      resolve(token);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window.parent) return;
      if (
        !event.origin.startsWith('chrome-extension://') &&
        !event.origin.startsWith('moz-extension://')
      ) {
        return;
      }
      const data = event.data as { type?: unknown; token?: unknown };
      if (data?.type !== DAEMON_AUTH_MESSAGE_TYPE) return;
      const token = typeof data.token === 'string' ? data.token : '';
      finish(token.trim() || undefined);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    window.addEventListener('message', onMessage);
  });
}

export function removeDaemonTokenFromUrl(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  let changed = false;
  if (url.searchParams.has('token')) {
    url.searchParams.delete('token');
    changed = true;
  }
  if (url.hash) {
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    if (hashParams.has('token')) {
      hashParams.delete('token');
      const rest = hashParams.toString();
      url.hash = rest ? `#${rest}` : '';
      changed = true;
    }
  }
  if (changed) window.history.replaceState(window.history.state, '', url);
}

export function getDaemonAuthHeaders(): HeadersInit | undefined {
  const token = getDaemonToken();
  return token ? { Authorization: `Bearer ${token}` } : undefined;
}

export function getAllowedDaemonOrigin(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      !/^[a-z0-9._\-[\]:]+$/iu.test(parsed.hostname)
    ) {
      return '';
    }
    // A bracketed IPv6 literal is not a valid CSP host-source (CSP3 host-part
    // excludes '[', ']' and ':'). The invalid source expression is ignored
    // while the rest of connect-src stays in effect, so a remote
    // http://[::1]:4170 target remains blocked and the gate would loop on
    // "unreachable" with only a console violation as evidence. Exempt the
    // page's own origin: 'self' covers it, and qwen serve --hostname '[::1]'
    // is a documented deployment.
    if (
      parsed.hostname.startsWith('[') &&
      typeof window !== 'undefined' &&
      parsed.origin !== window.location.origin
    ) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function isDaemonMixedContent(daemonOrigin: string): boolean {
  if (typeof window === 'undefined' || window.location.protocol !== 'https:') {
    return false;
  }
  const target = new URL(daemonOrigin || window.location.origin);
  return (
    target.protocol === 'http:' &&
    !isLoopbackHostname(target.hostname) &&
    !target.hostname.endsWith('.localhost')
  );
}

export function buildDaemonConnectionUrl(
  raw: string,
  currentHref: string,
): string | undefined {
  const daemonOrigin = getAllowedDaemonOrigin(raw);
  if (!daemonOrigin) return undefined;
  const url = new URL(currentHref);
  url.pathname = buildSessionPathname(url.pathname, undefined);
  url.searchParams.delete('workspace');
  url.searchParams.delete('context');
  url.searchParams.delete('addWorkspace');
  url.searchParams.delete('workspaceReturn');
  url.searchParams.delete('addRemoteWorkspace');
  url.searchParams.delete('token');
  // Session-scoped like the rest: a `?split=` deep link names sessions of the
  // daemon being left behind.
  url.searchParams.delete('split');
  url.searchParams.delete('inboxEvent');
  if (daemonOrigin === url.origin) {
    url.searchParams.delete('daemon');
  } else {
    url.searchParams.set('daemon', daemonOrigin);
  }
  url.hash = '';
  return url.toString();
}

// Target confirmation is separate from the persistent Connections catalog:
// only the last confirmed origin is trusted automatically in this tab.
const DAEMON_TARGET_CONFIRMATION_KEY = 'qwen-daemon-target-confirmed';

export function confirmDaemonTarget(origin: string): void {
  try {
    window.sessionStorage.setItem(DAEMON_TARGET_CONFIRMATION_KEY, origin);
  } catch {
    // Without storage the next load asks for confirmation again.
  }
}

export function isKnownDaemonTarget(origin: string): boolean {
  if (origin === window.location.origin) return true;
  try {
    return (
      window.sessionStorage.getItem(DAEMON_TARGET_CONFIRMATION_KEY) === origin
    );
  } catch {
    return false;
  }
}

export function navigateToDaemon(
  raw: string,
  token?: string,
  options?: {
    continueFlow?: 'workspace' | 'connection';
  },
): boolean {
  const daemonOrigin = getAllowedDaemonOrigin(raw);
  const builtUrl = buildDaemonConnectionUrl(raw, window.location.href);
  if (!daemonOrigin || !builtUrl) return false;
  const nextUrl = new URL(builtUrl);
  const continuation =
    options?.continueFlow === 'workspace'
      ? (['addRemoteWorkspace', 'browse'] as const)
      : options?.continueFlow === 'connection'
        ? (['addRemoteConnection', 'verify'] as const)
        : undefined;
  if (continuation) {
    nextUrl.searchParams.set(continuation[0], continuation[1]);
  }
  // Read before the assign: getDaemonBaseUrl() follows the live URL.
  const previousDaemonOrigin = getDaemonBaseUrl() || window.location.origin;
  if (token !== undefined) persistDaemonToken(token.trim(), daemonOrigin);
  confirmDaemonTarget(daemonOrigin);
  // A `?daemon=` that does not resolve still has to be rewritten away. Without
  // this the gate's "return to local workspaces" escape hatch — which targets
  // the page origin, and `getDaemonBaseUrl()` reports the page origin for an
  // unresolvable override — would reload the same invalid URL and loop.
  const requestedOverride = new URLSearchParams(window.location.search).get(
    'daemon',
  );
  const urlAlreadyNamesTarget =
    requestedOverride === null ||
    getAllowedDaemonOrigin(requestedOverride) === daemonOrigin;
  if (daemonOrigin === previousDaemonOrigin && urlAlreadyNamesTarget) {
    // Reconnecting to the target already in use. `nextUrl` is built for a
    // target CHANGE: it resets the pathname and drops `?workspace=`,
    // `?context=`, `?split=` and the hash, so assigning it would reboot the
    // shell out of the open session that a plain refresh keeps. The current URL
    // already names this target, and boot has already scrubbed any `?token=`
    // from it — so reloading is exactly the plain refresh this case means.
    // Unless the credential cannot outlive it: with storage disabled the
    // reloaded page would boot with no token at all, so stay on this one.
    if (token !== undefined && !hasReloadSurvivableDaemonToken()) return false;
    if (continuation) {
      const currentUrl = new URL(window.location.href);
      currentUrl.searchParams.set(continuation[0], continuation[1]);
      window.history.replaceState(window.history.state, '', currentUrl);
    }
    window.location.reload();
    return true;
  }
  // The per-tab split set (App.tsx's refresh restore) is session-scoped state
  // for the daemon being left, and a switch back to the page origin leaves one
  // just the same: this navigation stays in the same tab, so the entry would
  // survive and boot the next daemon into a split of sessions it has never had.
  clearSplitSessions();
  // The fragment belongs to the rejected target, so do not persist it under
  // the page origin's storage key when the escape hatch changes targets.
  if (
    token?.trim() &&
    readStoredDaemonToken(daemonTokenStorageKey(daemonOrigin)) === undefined
  ) {
    return false;
  }
  window.location.assign(nextUrl.toString());
  return true;
}
