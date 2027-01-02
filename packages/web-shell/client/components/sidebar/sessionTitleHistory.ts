/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

export type SessionTitleHistorySource = 'prompt' | 'auto' | 'manual';

export interface SessionTitleHistoryEntry {
  readonly displayName: string;
  readonly source: SessionTitleHistorySource;
  readonly updatedAt: string | null;
}

export interface SessionTitleHistoryResult {
  readonly sessionId: string;
  readonly current: SessionTitleHistoryEntry | null;
  readonly history: readonly SessionTitleHistoryEntry[];
}

export type SessionTitleHistoryLoader = (
  signal: AbortSignal,
) => Promise<SessionTitleHistoryResult | undefined>;

const SESSION_TITLE_HISTORY_CAPABILITY = 'session_title_history';
const MAX_CACHE_ENTRIES = 120;

const historyCache = new Map<string, SessionTitleHistoryResult>();

export function isSessionTitleHistorySupported(
  capabilities: Pick<DaemonCapabilities, 'features'> | null | undefined,
): boolean {
  return Boolean(
    capabilities?.features?.includes(SESSION_TITLE_HISTORY_CAPABILITY),
  );
}

export function createSidebarSessionTitleHistoryLoader(
  client: Pick<
    DaemonClient,
    | 'getSessionTitleHistory'
    | 'getStandaloneSessionTitleHistory'
    | 'workspaceByCwd'
  >,
  capabilities: Pick<DaemonCapabilities, 'features'> | null | undefined,
  session: Pick<DaemonSessionSummary, 'sessionId' | 'sourceType'>,
  workspaceCwd?: string,
): SessionTitleHistoryLoader | undefined {
  if (!isSessionTitleHistorySupported(capabilities)) {
    return undefined;
  }
  if (session.sourceType === 'qwen-live') {
    return undefined;
  }
  if (session.sourceType === 'standalone') {
    return (signal) =>
      client.getStandaloneSessionTitleHistory(session.sessionId, { signal });
  }
  const useWorkspaceRoute =
    Boolean(workspaceCwd) &&
    Boolean(capabilities?.features?.includes('workspace_qualified_rest_core'));
  return (signal) =>
    useWorkspaceRoute
      ? client
          .workspaceByCwd(workspaceCwd!)
          .getSessionTitleHistory(session.sessionId, { signal })
      : client.getSessionTitleHistory(session.sessionId, { signal });
}

export function useSidebarSessionTitleHistoryLoader(
  client: Pick<
    DaemonClient,
    | 'getSessionTitleHistory'
    | 'getStandaloneSessionTitleHistory'
    | 'workspaceByCwd'
  >,
  capabilities: Pick<DaemonCapabilities, 'features'> | null | undefined,
  getSessionWorkspaceCwd: (session: DaemonSessionSummary) => string | undefined,
) {
  return useCallback(
    (target: DaemonSessionSummary) =>
      createSidebarSessionTitleHistoryLoader(
        client,
        capabilities,
        target,
        getSessionWorkspaceCwd(target),
      ),
    [client, capabilities, getSessionWorkspaceCwd],
  );
}

function getCachedHistory(
  cacheKey: string,
): SessionTitleHistoryResult | undefined {
  const hit = historyCache.get(cacheKey);
  if (!hit) return undefined;
  historyCache.delete(cacheKey);
  historyCache.set(cacheKey, hit);
  return hit;
}

function setCachedHistory(
  cacheKey: string,
  result: SessionTitleHistoryResult,
): void {
  historyCache.delete(cacheKey);
  historyCache.set(cacheKey, result);
  while (historyCache.size > MAX_CACHE_ENTRIES) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    historyCache.delete(oldest);
  }
}

export function invalidateSessionTitleHistoryCache(sessionId?: string): void {
  if (!sessionId) {
    historyCache.clear();
    return;
  }
  const needle = `:${sessionId}:`;
  for (const key of historyCache.keys()) {
    if (key.includes(needle)) {
      historyCache.delete(key);
    }
  }
}

/**
 * Picks the most useful historical title for the compact hover details card:
 * prefers the earliest `prompt` entry when distinct from the current title,
 * falling back to the most recently displaced distinct title.
 */
export function pickTooltipPriorTitle(
  history: readonly SessionTitleHistoryEntry[],
  currentLabel?: string,
): SessionTitleHistoryEntry | undefined {
  const trimmedCurrent = (currentLabel ?? '').trim();
  const distinct = history.filter(
    (entry) =>
      entry.displayName.trim().length > 0 &&
      entry.displayName.trim() !== trimmedCurrent,
  );
  if (distinct.length === 0) return undefined;
  for (let i = distinct.length - 1; i >= 0; i--) {
    const entry = distinct[i]!;
    if (entry.source === 'prompt') return entry;
  }
  return distinct[0];
}

export function useSessionTitleHistory(
  loader: SessionTitleHistoryLoader | undefined,
  cacheKey: string,
  enabled: boolean,
): {
  result: SessionTitleHistoryResult | undefined;
  loading: boolean;
} {
  const loaderRef = useRef(loader);
  useEffect(() => {
    loaderRef.current = loader;
  }, [loader]);
  const active = enabled && Boolean(loader);
  const cached = active ? getCachedHistory(cacheKey) : undefined;
  const [state, setState] = useState<{
    cacheKey: string;
    result: SessionTitleHistoryResult | undefined;
    loading: boolean;
  }>({
    cacheKey,
    result: cached,
    loading: Boolean(active && !cached),
  });
  if (state.cacheKey !== cacheKey) {
    setState({
      cacheKey,
      result: cached,
      loading: Boolean(active && !cached),
    });
  }

  useEffect(() => {
    const load = loaderRef.current;
    if (!active || !load) {
      setState({ cacheKey, result: undefined, loading: false });
      return;
    }
    const existing = getCachedHistory(cacheKey);
    if (existing) {
      setState({ cacheKey, result: existing, loading: false });
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ cacheKey, result: undefined, loading: true });
    void load(controller.signal)
      .then((loaded) => {
        if (cancelled || controller.signal.aborted) return;
        if (loaded) {
          setCachedHistory(cacheKey, loaded);
        }
        setState({ cacheKey, result: loaded, loading: false });
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setState({ cacheKey, result: undefined, loading: false });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [active, cacheKey]);

  const current =
    state.cacheKey === cacheKey
      ? state
      : { result: cached, loading: Boolean(active && !cached) };
  return { result: current.result, loading: current.loading };
}
