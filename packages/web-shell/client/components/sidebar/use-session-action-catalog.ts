import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSort } from './session-family-time';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';

export interface SessionActionCatalogOptions {
  enabled: boolean;
  client: DaemonClient;
  scopeKey: string;
  workspaces: readonly { cwd: string; trusted: boolean }[];
  lockedWorkspaceCwd?: string;
  includeStandalone: boolean;
  organizationEnabled?: boolean;
  sortBy?: SessionSort;
  sessions?: readonly DaemonSessionSummary[];
  standaloneSessions?: readonly DaemonSessionSummary[];
  refreshKey?: number;
}

export interface SessionActionCatalogEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

const PAGE_OPTIONS = { archiveState: 'active', pageSize: 100 } as const;
const CONCURRENCY = 4;

export function useSessionActionCatalog({
  enabled,
  client,
  scopeKey,
  workspaces,
  lockedWorkspaceCwd,
  includeStandalone,
  organizationEnabled,
  sortBy,
  sessions,
  standaloneSessions,
  refreshKey,
}: SessionActionCatalogOptions) {
  const standalone = enabled && includeStandalone && !lockedWorkspaceCwd;
  const workspaceKey = JSON.stringify(
    enabled
      ? workspaces
          .filter(
            ({ cwd, trusted }) =>
              trusted === true &&
              /^(?:[a-z]:)?[\\/]/i.test(cwd) &&
              (!lockedWorkspaceCwd || cwd === lockedWorkspaceCwd),
          )
          .map(({ cwd }) => cwd)
          .sort()
      : [],
  );
  const scope = useMemo(
    () => ({
      client,
      scopeKey,
      standalone,
      cwds: new Set(JSON.parse(workspaceKey) as string[]),
      refreshKey,
      workspaceOptions: {
        ...PAGE_OPTIONS,
        ...(organizationEnabled
          ? { view: 'organized' as const, group: 'all' }
          : {}),
        ...(sortBy ? { sortBy } : {}),
      },
    }),
    [
      client,
      scopeKey,
      standalone,
      workspaceKey,
      refreshKey,
      organizationEnabled,
      sortBy,
    ],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    entries: SessionActionCatalogEntry[];
    partial: boolean;
  }>();
  const active = standalone || scope.cwds.size > 0;

  // The shared store is keyed by client, not by the host's authorization epoch.
  const cacheOwners = useRef(new WeakMap<DaemonClient, string | null>());
  useEffect(() => {
    const owner = cacheOwners.current.get(scope.client);
    const sameOwner = owner === undefined || owner === scope.scopeKey;
    cacheOwners.current.set(scope.client, sameOwner ? scope.scopeKey : null);
    if (!active) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const store = getSessionCatalogStore(scope.client);
    const sources: Array<string | undefined> = [...scope.cwds];
    if (scope.standalone) sources.push(undefined);
    const queue = sources.values();
    const entries: SessionActionCatalogEntry[] = [];
    let partial = false;

    async function worker() {
      for (const workspaceCwd of queue) {
        if (signal.aborted) return;
        const seen = new Set<string>();
        let cursor: string | undefined;
        try {
          do {
            // The shared reuse lookup matches heads only, even given a cursor.
            const head =
              workspaceCwd && !cursor && sameOwner && !scope.refreshKey
                ? await store.getFreshOrInFlightWorkspacePage(
                    workspaceCwd,
                    scope.workspaceOptions,
                    1_500,
                    signal,
                  )
                : undefined;
            if (signal.aborted) return;
            const options = {
              ...(workspaceCwd ? scope.workspaceOptions : PAGE_OPTIONS),
              cursor,
            };
            const page =
              head ??
              (await (workspaceCwd
                ? scope.client.listWorkspaceSessionsPage(
                    workspaceCwd,
                    options,
                    { signal },
                  )
                : scope.client.listStandaloneSessionsPage(options, {
                    signal,
                  })));
            if (signal.aborted) return;
            if (page.truncated || page.liveMergeFailed) partial = true;
            for (const session of page.sessions) {
              if (
                workspaceCwd
                  ? session.workspaceCwd !== workspaceCwd ||
                    session.sourceType === 'standalone'
                  : session.sourceType !== 'standalone'
              ) {
                partial = true;
                continue;
              }
              entries.push({ workspaceCwd, session });
            }
            cursor = page.nextCursor;
            if (cursor && seen.has(cursor)) {
              partial = true;
              break;
            }
            if (cursor) seen.add(cursor);
          } while (cursor);
        } catch {
          partial = true;
        }
      }
    }
    void Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker),
    ).then(() => {
      if (!signal.aborted) setResult({ scope, entries, partial });
    });
    return () => controller.abort();
  }, [active, scope]);

  const current = result?.scope === scope ? result : undefined;
  const entries = useMemo(() => {
    if (!active) return [];
    const rows = new Map<string, SessionActionCatalogEntry>();
    function add(entry: SessionActionCatalogEntry) {
      const { workspaceCwd, session } = entry;
      const key = JSON.stringify([workspaceCwd, session.sessionId]);
      const previous = rows.get(key)?.session;
      if (
        previous &&
        Date.parse(previous.updatedAt ?? '') >
          Date.parse(session.updatedAt ?? '')
      )
        return;
      rows.set(key, entry);
    }
    for (const entry of current?.entries ?? []) add(entry);
    for (const session of sessions ?? []) {
      if (
        scope.cwds.has(session.workspaceCwd) &&
        session.sourceType !== 'standalone'
      ) {
        add({ session, workspaceCwd: session.workspaceCwd });
      }
    }
    if (scope.standalone) {
      for (const session of standaloneSessions ?? []) {
        if (session.sourceType === 'standalone') add({ session });
      }
    }
    return [...rows.values()].filter(({ session }) => !session.isArchived);
  }, [active, current, scope, sessions, standaloneSessions]);
  return {
    entries,
    loading: active && !current,
    partial: current?.partial ?? false,
  };
}
