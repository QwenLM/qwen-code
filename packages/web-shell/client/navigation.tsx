/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellProps } from './App';
import {
  hasUnsavedNavigationGuard,
  runNavigationWithGuard,
} from './unsaved-navigation-guard';
import { useOptionalWorkspaceRuntime } from './utils/workspace-context';
import {
  buildNavigationUrl,
  normalizeNavigationBasePath,
  parseSettingsScope,
  readNavigationUrl,
  type SessionUrlTarget,
  type SettingsScope,
  type WebShellPage,
  type WebShellRoute,
} from './utils/navigationUrl';

export type { SettingsScope, WebShellPage } from './utils/navigationUrl';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;
export interface WebShellSettingsRouteOptions {
  category?: string;
  scope?: SettingsScope;
}
export interface WebShellUrlNavigationOptions {
  /** URL pathname containing the shell, e.g. /agentic-code. Defaults to root. */
  basePath?: string;
}
export interface NavigationSessionProps {
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}
interface NavigationState {
  route: WebShellRoute;
  target: NavigationSessionProps;
  revision: number;
  historyRevision?: number;
}
interface NavigationController {
  basePath: string;
  route: WebShellRoute;
  revision: number;
  historyRevision?: number;
  openPage: (
    page: WebShellPage,
    options?: WebShellSettingsRouteOptions,
  ) => void;
  replaceSettingsParams: (params: WebShellSettingsRouteOptions) => void;
  returnToChat: () => void;
  reconcilePage: (page: WebShellPage | undefined) => void;
  beginSessionNavigation: (
    sessionId?: string,
    workspaceId?: string,
    sessionContext?: DaemonProductSessionContext,
    historyMode?: 'replace',
  ) => void;
  holdSessionForMove: (
    sessionId: string,
  ) => ((follow: boolean) => boolean) | undefined;
  trackSessionMove: (
    sessionId: string,
    sourceWorkspaceId: string | undefined,
  ) => (targetWorkspaceId: string | undefined) => void;
  cancelSessionNavigation: () => void;
  finishNewChat: (context?: DaemonProductSessionContext) => void;
}
const NavigationContext = createContext<NavigationController | undefined>(
  undefined,
);
export const useWebShellNavigation = () => useContext(NavigationContext);
const STATE_KEY = '__qwenWebShellNavigation';

function historyLocation(fallbackIndex = 0) {
  const { navigation } = window as Window & {
    navigation?: { currentEntry?: { index: number } };
  };
  const state = window.history.state;
  const index = navigation?.currentEntry?.index ?? state?.[STATE_KEY]?.index;
  return {
    href: window.location.href,
    state: state as unknown,
    index: typeof index === 'number' ? index : fallbackIndex,
  };
}

type HistoryWriteRecorder = () => void;
const historyWriteRecorders = new Set<HistoryWriteRecorder>();
let historyTrackingInstalled = false;
let nativeHistoryReplaceState: History['replaceState'] = () => undefined;
let nativeHistoryPushState: History['pushState'] = () => undefined;

function notifyHistoryWrite(): void {
  for (const record of historyWriteRecorders) record();
}

const patchedHistoryReplaceState: History['replaceState'] = function (
  this: History,
  ...args: Parameters<History['replaceState']>
) {
  nativeHistoryReplaceState.apply(this, args);
  notifyHistoryWrite();
};

const patchedHistoryPushState: History['pushState'] = function (
  this: History,
  ...args: Parameters<History['pushState']>
) {
  nativeHistoryPushState.apply(this, args);
  notifyHistoryWrite();
};

function installHistoryWriteTracking(): void {
  if (historyTrackingInstalled) return;
  nativeHistoryReplaceState = History.prototype.replaceState;
  nativeHistoryPushState = History.prototype.pushState;
  History.prototype.replaceState = patchedHistoryReplaceState;
  History.prototype.pushState = patchedHistoryPushState;
  historyTrackingInstalled = true;
}

if (typeof History !== 'undefined') installHistoryWriteTracking();

function trackHistoryWrites(record: HistoryWriteRecorder): () => void {
  if (!historyTrackingInstalled) installHistoryWriteTracking();
  historyWriteRecorders.add(record);
  return () => {
    historyWriteRecorders.delete(record);
  };
}

function sessionTarget(route: SessionUrlTarget): NavigationSessionProps {
  return {
    sessionId: route.sessionId,
    workspaceId: route.workspaceId,
    sessionContext: route.context ? { kind: route.context } : undefined,
  };
}
function sessionRoute(target: NavigationSessionProps): WebShellRoute {
  const kind = target.sessionContext?.kind;
  return {
    page: 'chat',
    sessionId: target.sessionId,
    workspaceId: target.workspaceId,
    context: kind === 'standalone' || kind === 'live' ? kind : undefined,
  };
}
function readReturnSource(basePath: string): URL | undefined {
  const value: unknown = window.history.state?.[STATE_KEY];
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as { basePath?: unknown; source?: unknown };
  if (entry.basePath !== basePath || typeof entry.source !== 'string') {
    return undefined;
  }
  try {
    const source = new URL(entry.source, window.location.origin);
    return source.origin === window.location.origin ? source : undefined;
  } catch {
    return undefined;
  }
}

function sessionMoveKey(
  basePath: string,
  baseUrl: string | undefined,
  url: URL,
  sessionId: string,
): string {
  return `${STATE_KEY}:moves:${JSON.stringify([
    basePath,
    baseUrl,
    url.searchParams.get('daemon'),
    sessionId,
  ])}`;
}

type WorkspaceMoves = Map<string | undefined, string | undefined>;

function readStoredMoves(key: string): WorkspaceMoves | undefined {
  try {
    const value: unknown = JSON.parse(
      window.sessionStorage.getItem(key) ?? 'null',
    );
    if (!Array.isArray(value)) return undefined;
    const moves: WorkspaceMoves = new Map();
    for (const entry of value) {
      if (!Array.isArray(entry) || entry.length !== 2) return undefined;
      const [from, to]: unknown[] = entry;
      if (
        (from !== null && typeof from !== 'string') ||
        (to !== null && typeof to !== 'string')
      ) {
        return undefined;
      }
      moves.set(from ?? undefined, to ?? undefined);
    }
    return moves;
  } catch {
    return undefined;
  }
}

export function WebShellNavigationBoundary({
  options,
  externalTarget,
  onSessionIdChange,
  children,
}: {
  options?: WebShellUrlNavigationOptions;
  externalTarget: NavigationSessionProps;
  onSessionIdChange?: WebShellProps['onSessionIdChange'];
  children: (
    target: NavigationSessionProps,
    onChange: NonNullable<WebShellProps['onSessionIdChange']>,
  ) => ReactNode;
}) {
  const enabled = options !== undefined;
  const basePath = normalizeNavigationBasePath(options?.basePath);
  const daemonBaseUrl = useOptionalWorkspaceRuntime()?.baseUrl;
  const sessionMoves = useRef(new Map<string, WorkspaceMoves>());
  const lastLocationRef = useRef(historyLocation());
  const resolveMovedRoute = useCallback(
    (url: URL, route: WebShellRoute | undefined) => {
      if (route?.page !== 'chat' || !route.sessionId || route.context) {
        return route;
      }
      const key = sessionMoveKey(basePath, daemonBaseUrl, url, route.sessionId);
      const moves = sessionMoves.current.get(key) ?? readStoredMoves(key);
      if (!moves?.has(route.workspaceId)) return route;
      return { ...route, workspaceId: moves.get(route.workspaceId) };
    },
    [basePath, daemonBaseUrl],
  );
  const readReturnTarget = useCallback(
    (repairHistory = false) => {
      const source = readReturnSource(basePath);
      if (!source) return undefined;
      const savedRoute = readNavigationUrl(source, basePath);
      const route = resolveMovedRoute(source, savedRoute);
      if (route?.page !== 'chat') return undefined;
      if (repairHistory && route !== savedRoute) {
        window.history.replaceState(
          {
            ...window.history.state,
            [STATE_KEY]: {
              ...window.history.state[STATE_KEY],
              basePath,
              source: buildNavigationUrl(source, route, basePath).href,
            },
          },
          '',
        );
        lastLocationRef.current = historyLocation(
          lastLocationRef.current.index,
        );
      }
      return sessionTarget(route);
    },
    [basePath, resolveMovedRoute],
  );
  const [state, setState] = useState<NavigationState>(() => {
    const url = enabled ? new URL(window.location.href) : undefined;
    const urlRoute = url
      ? resolveMovedRoute(url, readNavigationUrl(url, basePath))
      : undefined;
    const explicitTarget =
      externalTarget.sessionId !== undefined ||
      externalTarget.workspaceId !== undefined ||
      externalTarget.workspaceCwd !== undefined;
    const explicit =
      explicitTarget ||
      (externalTarget.sessionContext !== undefined &&
        !(urlRoute?.page === 'chat' && urlRoute.sessionId));
    const target = explicit
      ? externalTarget
      : urlRoute?.page === 'chat'
        ? sessionTarget(urlRoute)
        : enabled
          ? (readReturnTarget() ?? {})
          : externalTarget;
    return {
      route: explicit ? sessionRoute(target) : (urlRoute ?? { page: 'chat' }),
      target,
      revision: 0,
    };
  });
  const current = useRef(state);
  current.current = state;
  const pendingSession = useRef<{ sessionId?: string } | undefined>({
    sessionId: state.target.sessionId,
  });
  const movingSession = useRef<
    | {
        isCurrent: () => boolean;
        reportClose?: () => void;
      }
    | undefined
  >(undefined);
  const userSessionNavigation = useRef(false);
  const restoringHistory = useRef(false);
  const rollback = useRef<(() => void) | null>(null);
  const replayTarget = useRef<string | null>(null);
  const externalKey = JSON.stringify(externalTarget);
  const previousExternalKey = useRef(externalKey);
  const observedExternalKeyRef = useRef(externalKey);
  const externalRequestIdRef = useRef(0);
  const latestExternalRequestRef = useRef({
    key: externalKey,
    target: externalTarget,
  });

  const commit = useCallback(
    (
      route: WebShellRoute,
      target: NavigationSessionProps,
      mode: 'push' | 'replace' | 'replay',
    ) => {
      if (!enabled) return;
      const pathname = window.location.pathname;
      if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) return;
      if (mode !== 'replay') {
        const before = new URL(window.location.href);
        const url = buildNavigationUrl(before, route, basePath);
        if (route.page !== 'chat') {
          if (url.searchParams.get('view') === 'cockpit') {
            url.searchParams.delete('view');
          }
        }
        const existing = window.history.state;
        const historyState = {
          ...(existing && typeof existing === 'object' ? existing : {}),
          [STATE_KEY]: {
            basePath,
            index: lastLocationRef.current.index + (mode === 'push' ? 1 : 0),
            source:
              route.page !== 'chat'
                ? buildNavigationUrl(
                    before,
                    current.current.route.page === 'chat'
                      ? current.current.route
                      : sessionRoute(readReturnTarget() ?? {}),
                    basePath,
                  ).href
                : undefined,
          },
        };
        if (url.href !== before.href) {
          window.history[mode === 'push' ? 'pushState' : 'replaceState'](
            historyState,
            '',
            url,
          );
        }
      }
      lastLocationRef.current = historyLocation();
      const next: NavigationState = {
        route,
        target,
        revision:
          current.current.revision +
          (mode === 'replay' || route.page !== current.current.route.page
            ? 1
            : 0),
      };
      const historyRevision =
        mode === 'replay' ? next.revision : current.current.historyRevision;
      next.historyRevision = historyRevision;
      current.current = next;
      setState(next);
    },
    [basePath, enabled, readReturnTarget],
  );

  useEffect(() => {
    if (!enabled) return;
    if (current.current.route.page !== 'chat') readReturnTarget(true);
    commit(current.current.route, current.current.target, 'replace');
  }, [commit, enabled, readReturnTarget]);

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    return trackHistoryWrites(() => {
      lastLocationRef.current = historyLocation(lastLocationRef.current.index);
    });
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    if (observedExternalKeyRef.current === externalKey) return;
    observedExternalKeyRef.current = externalKey;
    const target = externalTarget;
    const requestKey = externalKey;
    latestExternalRequestRef.current = { key: requestKey, target };
    const requestId = ++externalRequestIdRef.current;
    if (previousExternalKey.current === externalKey) return;
    if (
      JSON.stringify(sessionRoute(externalTarget)) ===
        JSON.stringify(sessionRoute(current.current.target)) &&
      (externalTarget.workspaceCwd === undefined ||
        externalTarget.workspaceCwd === current.current.target.workspaceCwd)
    ) {
      previousExternalKey.current = externalKey;
      return;
    }
    runNavigationWithGuard(
      () => {
        if (externalRequestIdRef.current !== requestId) {
          const latest = latestExternalRequestRef.current;
          previousExternalKey.current = latest.key;
          pendingSession.current = { sessionId: latest.target.sessionId };
          commit(sessionRoute(latest.target), latest.target, 'replace');
          return;
        }
        previousExternalKey.current = requestKey;
        pendingSession.current = { sessionId: target.sessionId };
        commit(sessionRoute(target), target, 'replace');
      },
      () => {
        previousExternalKey.current = latestExternalRequestRef.current.key;
      },
    );
  }, [commit, enabled, externalKey, externalTarget]);

  const popStateHandlerRef = useRef<(event: PopStateEvent) => void>(
    () => undefined,
  );
  const handlePopState = (event: PopStateEvent) => {
    if (!enabled) return;
    if (rollback.current) {
      event.stopImmediatePropagation();
      const prompt = rollback.current;
      rollback.current = null;
      prompt();
      return;
    }
    const previous = lastLocationRef.current;
    const destination = historyLocation();
    const replay = replayTarget.current === destination.href;
    replayTarget.current = null;
    if (!replay && hasUnsavedNavigationGuard()) {
      event.stopImmediatePropagation();
      const delta = destination.index - previous.index;
      const prompt = () =>
        runNavigationWithGuard(() => {
          replayTarget.current = destination.href;
          window.history.go(delta || -1);
        });
      if (delta) {
        // Return to the existing entry before prompting so Keep preserves both neighbors.
        rollback.current = prompt;
        window.history.go(-delta);
      } else {
        // Older hosts can supply entries without an index.
        window.history.pushState(previous.state, '', previous.href);
        prompt();
      }
      return;
    }
    const url = new URL(window.location.href);
    const savedRoute = readNavigationUrl(url, basePath);
    const route = resolveMovedRoute(url, savedRoute);
    userSessionNavigation.current = false;
    restoringHistory.current = true;
    if (!route) {
      lastLocationRef.current = destination;
      return;
    }
    if (route !== savedRoute) {
      window.history.replaceState(
        window.history.state,
        '',
        buildNavigationUrl(url, route, basePath),
      );
    }
    const target =
      route.page === 'chat'
        ? sessionTarget(route)
        : (readReturnTarget(true) ?? {});
    const changed =
      JSON.stringify(sessionRoute(target)) !==
      JSON.stringify(sessionRoute(current.current.target));
    pendingSession.current = changed
      ? { sessionId: target.sessionId }
      : undefined;
    restoringHistory.current = changed;
    commit(route, target, 'replay');
  };
  useIsomorphicLayoutEffect(() => {
    popStateHandlerRef.current = handlePopState;
  });
  // Register once in the layout phase so this listener is attached before
  // App's passive popstate listener; Chromium runs same-target listeners in
  // registration order even when one of them is registered for capture.
  useIsomorphicLayoutEffect(() => {
    const listener = (event: PopStateEvent) =>
      popStateHandlerRef.current(event);
    window.addEventListener('popstate', listener, { capture: true });
    return () =>
      window.removeEventListener('popstate', listener, { capture: true });
  }, []);

  const handleSessionChange = useCallback<
    NonNullable<WebShellProps['onSessionIdChange']>
  >(
    function reportSessionChange(
      sessionId,
      workspaceId,
      workspaceCwd,
      sessionContext,
    ) {
      if (enabled) {
        const move = movingSession.current;
        if (sessionId === undefined && move?.isCurrent()) {
          // The source attachment can close before the move response arrives.
          move.reportClose = () =>
            reportSessionChange(
              sessionId,
              workspaceId,
              workspaceCwd,
              sessionContext,
            );
          return;
        }
        if (
          pendingSession.current &&
          pendingSession.current.sessionId !== sessionId
        ) {
          return;
        }
        const wasPending = pendingSession.current !== undefined;
        pendingSession.current = undefined;
        const target = { sessionId, workspaceId, workspaceCwd, sessionContext };
        if (
          current.current.route.page === 'chat' ||
          userSessionNavigation.current
        ) {
          const nextRoute = sessionRoute(target);
          const before = current.current.route;
          const sameSession =
            before.page === 'chat' && before.sessionId === sessionId;
          commit(
            nextRoute,
            target,
            restoringHistory.current
              ? 'replay'
              : wasPending || (sameSession && !userSessionNavigation.current)
                ? 'replace'
                : 'push',
          );
        } else {
          current.current = { ...current.current, target };
          setState(current.current);
        }
      }
      userSessionNavigation.current = false;
      restoringHistory.current = false;
      if (sessionContext)
        onSessionIdChange?.(
          sessionId,
          workspaceId,
          workspaceCwd,
          sessionContext,
        );
      else onSessionIdChange?.(sessionId, workspaceId, workspaceCwd);
    },
    [commit, enabled, onSessionIdChange],
  );
  const controller = useMemo<NavigationController | undefined>(
    () =>
      enabled
        ? {
            route: state.route,
            revision: state.revision,
            historyRevision: state.historyRevision,
            basePath,
            openPage: (page, options) => {
              restoringHistory.current = false;
              userSessionNavigation.current = false;
              if (page === 'settings') {
                if (current.current.route.page === 'settings' && !options) {
                  return;
                }
                const category = options?.category?.trim() || undefined;
                const scope = parseSettingsScope(options?.scope);
                const next: WebShellRoute = {
                  page: 'settings',
                  ...(category ? { category } : {}),
                  ...(scope ? { scope } : {}),
                };
                if (current.current.route.page === 'settings') {
                  if (
                    current.current.route.category === next.category &&
                    current.current.route.scope === next.scope
                  ) {
                    return;
                  }
                  commit(next, current.current.target, 'replace');
                  return;
                }
                commit(next, current.current.target, 'push');
                return;
              }
              if (current.current.route.page === page) return;
              commit({ page }, current.current.target, 'push');
            },
            replaceSettingsParams: (params) => {
              if (current.current.route.page !== 'settings') return;
              const category =
                'category' in params
                  ? params.category?.trim() || undefined
                  : current.current.route.category;
              const scope =
                'scope' in params
                  ? parseSettingsScope(params.scope)
                  : current.current.route.scope;
              if (
                current.current.route.category === category &&
                current.current.route.scope === scope
              ) {
                return;
              }
              commit(
                {
                  page: 'settings',
                  ...(category ? { category } : {}),
                  ...(scope ? { scope } : {}),
                },
                current.current.target,
                'replace',
              );
            },
            returnToChat: () => {
              restoringHistory.current = false;
              userSessionNavigation.current = false;
              const target = readReturnTarget() ?? {};
              pendingSession.current =
                JSON.stringify(sessionRoute(target)) !==
                JSON.stringify(sessionRoute(current.current.target))
                  ? { sessionId: target.sessionId }
                  : undefined;
              commit(sessionRoute(target), target, 'push');
            },
            reconcilePage: (page) => {
              if (userSessionNavigation.current) return;
              if (
                current.current.route.page === 'chat' ||
                (page ?? 'chat') === current.current.route.page
              )
                return;
              commit(
                page ? { page } : sessionRoute(current.current.target),
                current.current.target,
                'replace',
              );
            },
            cancelSessionNavigation: () => {
              userSessionNavigation.current = false;
              pendingSession.current = undefined;
            },
            finishNewChat: (sessionContext) => {
              if (!userSessionNavigation.current) return;
              userSessionNavigation.current = false;
              pendingSession.current = undefined;
              const target = {
                sessionId: undefined,
                workspaceId: undefined,
                workspaceCwd: undefined,
                sessionContext,
              };
              commit(sessionRoute(target), target, 'push');
            },
            beginSessionNavigation: (
              sessionId,
              workspaceId,
              sessionContext,
              historyMode,
            ) => {
              restoringHistory.current = false;
              userSessionNavigation.current = true;
              pendingSession.current = { sessionId };
              commit(
                sessionRoute({ sessionId, workspaceId, sessionContext }),
                current.current.target,
                historyMode ?? 'push',
              );
            },
            holdSessionForMove: (sessionId) => {
              const { route, revision } = current.current;
              if (route.page !== 'chat' || route.sessionId !== sessionId)
                return;
              const move: NonNullable<typeof movingSession.current> = {
                isCurrent: () => {
                  const latest = current.current;
                  return (
                    latest.revision === revision &&
                    latest.route.page === 'chat' &&
                    latest.route.sessionId === sessionId &&
                    latest.route.workspaceId === route.workspaceId &&
                    latest.route.context === route.context
                  );
                },
              };
              movingSession.current = move;
              return (follow) => {
                if (movingSession.current !== move) return false;
                movingSession.current = undefined;
                if (!move.isCurrent()) return false;
                if (!follow) move.reportClose?.();
                return true;
              };
            },
            trackSessionMove: (sessionId, from) => {
              const key = sessionMoveKey(
                basePath,
                daemonBaseUrl,
                new URL(window.location.href),
                sessionId,
              );
              return (to) => {
                if (from === to) return;
                const moves =
                  sessionMoves.current.get(key) ??
                  readStoredMoves(key) ??
                  new Map();
                for (const [oldSource, destination] of moves) {
                  if (destination === from) moves.set(oldSource, to);
                }
                moves.set(from, to);
                moves.delete(to);
                sessionMoves.current.set(key, moves);
                try {
                  window.sessionStorage.setItem(
                    key,
                    JSON.stringify([...moves]),
                  );
                } catch {
                  // Navigation still uses the in-memory aliases in this shell.
                }
                if (current.current.route.page !== 'chat') {
                  readReturnTarget(true);
                }
              };
            },
          }
        : undefined,
    [
      basePath,
      commit,
      daemonBaseUrl,
      enabled,
      readReturnTarget,
      state.revision,
      state.route,
      state.historyRevision,
    ],
  );
  return (
    <NavigationContext.Provider value={controller}>
      {children(enabled ? state.target : externalTarget, handleSessionChange)}
    </NavigationContext.Provider>
  );
}
