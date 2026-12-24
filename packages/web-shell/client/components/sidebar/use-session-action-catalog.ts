import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SessionSort } from './session-family-time';
import { mergeActionSummary } from './merge-action-summary';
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
  standaloneRefreshKey?: number;
}

export interface SessionActionCatalogEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

const PAGE_OPTIONS = { archiveState: 'active', pageSize: 100 } as const;
const CONCURRENCY = 4;

type SourceRows = Map<string, DaemonSessionSummary>;

function add(rows: SourceRows, session: DaemonSessionSummary) {
  const previous = rows.get(session.sessionId);
  rows.set(
    session.sessionId,
    previous ? mergeActionSummary(previous, session) : session,
  );
}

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
  standaloneRefreshKey,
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
      workspaceOptions: {
        ...PAGE_OPTIONS,
        ...(organizationEnabled
          ? { view: 'organized' as const, group: 'all' }
          : {}),
        ...(sortBy ? { sortBy } : {}),
      },
    }),
    [client, scopeKey, standalone, workspaceKey, organizationEnabled, sortBy],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    refreshKey?: number;
    refreshing?: boolean;
    rows: Map<string | undefined, SourceRows>;
    partial: boolean;
  }>();
  const active = standalone || scope.cwds.size > 0;
  const refreshStandalone = useRef<(() => void) | undefined>(undefined);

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
    const incomplete = new Set<string | undefined>();
    const ids = new Map<string, Set<string>>();
    const pending = new Map<string | undefined, Set<string>>();
    let running = false;

    async function scan(initial = false) {
      if (running || signal.aborted) return;
      const sources: Array<string | undefined> = [];
      if (initial) {
        sources.push(...scope.cwds);
        if (scope.standalone) sources.push(undefined);
      }
      // A signal during pagination may already be covered by the completed walk.
      for (const [cwd, candidates] of pending) {
        if (!cwd || [...candidates].some((id) => !ids.get(cwd)?.has(id)))
          sources.push(cwd);
      }
      pending.clear();
      if (!sources.length) return;
      running = true;
      if (!initial)
        setResult((previous) =>
          previous?.scope === scope
            ? { ...previous, refreshing: true }
            : previous,
        );
      const queue = sources.values();
      const pages = new Map<string | undefined, DaemonSessionSummary[]>();
      async function worker() {
        for (const workspaceCwd of queue) {
          if (signal.aborted) return;
          const entries: DaemonSessionSummary[] = [];
          pages.set(workspaceCwd, entries);
          incomplete.delete(workspaceCwd);
          const seen = new Set<string>();
          let cursor: string | undefined;
          try {
            do {
              // The shared reuse lookup matches heads only, even given a cursor.
              const head =
                initial && workspaceCwd && !cursor && sameOwner && !refreshKey
                  ? await store.getFreshOrInFlightWorkspacePage(
                      workspaceCwd,
                      scope.workspaceOptions,
                      1_500,
                      signal,
                      'qualified',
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
                  ? scope.client
                      .workspaceByCwd(workspaceCwd)
                      .listWorkspaceSessionsPage(options, { signal })
                  : scope.client.listStandaloneSessionsPage(options, {
                      signal,
                    })));
              if (signal.aborted) return;
              if (page.truncated || page.liveMergeFailed)
                incomplete.add(workspaceCwd);
              for (const session of page.sessions) {
                if (
                  workspaceCwd
                    ? session.workspaceCwd !== workspaceCwd ||
                      session.sourceType === 'standalone'
                    : session.sourceType !== 'standalone'
                ) {
                  incomplete.add(workspaceCwd);
                  continue;
                }
                entries.push(session);
              }
              cursor = page.nextCursor;
              if (cursor && seen.has(cursor)) {
                incomplete.add(workspaceCwd);
                break;
              }
              if (cursor) seen.add(cursor);
            } while (cursor);
          } catch {
            incomplete.add(workspaceCwd);
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker),
      );
      if (signal.aborted) return;
      for (const [cwd, page] of pages)
        if (cwd) ids.set(cwd, new Set(page.map((s) => s.sessionId)));
      const failures = new Set(incomplete);
      setResult((previous) => {
        const rows = new Map(
          previous?.scope === scope ? previous.rows : undefined,
        );
        for (const [cwd, page] of pages) {
          const source = new Map(failures.has(cwd) ? rows.get(cwd) : undefined);
          for (const session of page) add(source, session);
          rows.set(cwd, source);
        }
        return { scope, refreshKey, rows, partial: failures.size > 0 };
      });
      running = false;
      if (pending.size) void scan();
    }
    function refresh(cwd?: string, candidates: string[] = []) {
      pending.set(cwd, new Set([...(pending.get(cwd) ?? []), ...candidates]));
      void scan();
    }
    if (scope.standalone) refreshStandalone.current = () => refresh();
    const stop = [...scope.cwds].flatMap((cwd) => {
      let live = store.getWorkspaceLiveSessions(cwd);
      return [
        store.subscribeLiveSessions(cwd, () => {
          const previous = live;
          live = store.getWorkspaceLiveSessions(cwd);
          const added = [...(live?.keys() ?? [])].filter(
            (id) => !previous?.has(id),
          );
          if (added.length) refresh(cwd, added);
        }),
        store.subscribeWorkspacePages(cwd, () => {
          const page = store.getFreshWorkspacePage(
            cwd,
            scope.workspaceOptions,
            1_500,
            'qualified',
          );
          if (page)
            refresh(
              cwd,
              page.sessions.map((s) => s.sessionId),
            );
        }),
      ];
    });
    void scan(true);
    return () => {
      controller.abort();
      refreshStandalone.current = undefined;
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [active, scope, refreshKey]);
  const previousStandaloneKey = useRef(standaloneRefreshKey);
  useEffect(() => {
    if (previousStandaloneKey.current !== standaloneRefreshKey)
      refreshStandalone.current?.();
    previousStandaloneKey.current = standaloneRefreshKey;
  }, [standaloneRefreshKey]);

  const current = result?.scope === scope ? result : undefined;
  // A sidebar archive can disappear before even the first walk completes.
  const [archives, setArchives] = useState<{
    scope: typeof scope;
    entries: SessionActionCatalogEntry[];
  }>();
  const merged = useMemo(() => {
    const rows = new Map<string | undefined, SourceRows>();
    for (const cwd of scope.cwds)
      rows.set(cwd, new Map(current?.rows.get(cwd)));
    if (scope.standalone)
      rows.set(undefined, new Map(current?.rows.get(undefined)));
    function overlay(cwd: string | undefined, session: DaemonSessionSummary) {
      const source = rows.get(cwd);
      if (source) add(source, session);
    }
    const previous = archives?.scope === scope ? archives.entries : [];
    for (const { workspaceCwd, session } of previous)
      overlay(workspaceCwd, session);
    for (const session of sessions ?? []) {
      if (session.workspaceCwd && session.sourceType !== 'standalone')
        overlay(session.workspaceCwd, session);
    }
    for (const session of standaloneSessions ?? []) {
      if (session.sourceType === 'standalone') overlay(undefined, session);
    }
    const entries: SessionActionCatalogEntry[] = [];
    const archived: SessionActionCatalogEntry[] = [];
    for (const [workspaceCwd, source] of rows) {
      for (const session of source.values()) {
        (session.isArchived ? archived : entries).push({
          workspaceCwd,
          session,
        });
      }
    }
    const changed =
      archived.length !== previous.length ||
      previous.some(({ workspaceCwd, session }) => {
        const latest = rows.get(workspaceCwd)?.get(session.sessionId);
        return !latest?.isArchived || latest.updatedAt !== session.updatedAt;
      });
    return { entries, archived, changed };
  }, [archives, current, scope, sessions, standaloneSessions]);
  useEffect(() => {
    if (merged.changed) setArchives({ scope, entries: merged.archived });
    else if (archives && archives.scope !== scope) setArchives(undefined);
  }, [archives, scope, merged]);
  const store = getSessionCatalogStore(client);
  const revision = useSyncExternalStore(
    useCallback(
      (notify) => (active ? store.subscribeCatalog(notify) : () => {}),
      [active, store],
    ),
    () => (active ? store.getCatalogRevision() : 0),
    () => 0,
  );
  const entries = useMemo(() => {
    void revision;
    return merged.entries.filter(
      ({ session, workspaceCwd }) =>
        !store.isSessionDeleted(session.sessionId, workspaceCwd),
    );
  }, [merged.entries, store, revision]);
  return {
    entries,
    loading:
      active &&
      (!current || current.refreshing || current.refreshKey !== refreshKey),
    partial: current?.partial ?? false,
  };
}
