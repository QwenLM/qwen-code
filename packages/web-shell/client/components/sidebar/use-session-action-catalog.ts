import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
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

type SourceRows = Map<string, DaemonSessionSummary>;

function add(rows: SourceRows, session: DaemonSessionSummary) {
  const previous = rows.get(session.sessionId);
  if (
    previous &&
    Date.parse(previous.updatedAt ?? '') > Date.parse(session.updatedAt ?? '')
  )
    return;
  rows.set(session.sessionId, session);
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
    rows: Map<string | undefined, SourceRows>;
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
    const pages = new Map<string | undefined, DaemonSessionSummary[]>();
    const incomplete = new Set<string | undefined>();

    async function worker() {
      for (const workspaceCwd of queue) {
        if (signal.aborted) return;
        const entries: DaemonSessionSummary[] = [];
        pages.set(workspaceCwd, entries);
        const seen = new Set<string>();
        let cursor: string | undefined;
        try {
          do {
            // The shared reuse lookup matches heads only, even given a cursor.
            const head =
              workspaceCwd && !cursor && sameOwner && !refreshKey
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
    void Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker),
    ).then(() => {
      if (signal.aborted) return;
      setResult((previous) => {
        const rows = new Map<string | undefined, SourceRows>();
        for (const [cwd, page] of pages) {
          const retain = previous?.scope === scope && incomplete.has(cwd);
          const source = new Map(retain ? previous.rows.get(cwd) : undefined);
          for (const session of page) add(source, session);
          rows.set(cwd, source);
        }
        return { scope, refreshKey, rows, partial: incomplete.size > 0 };
      });
    });
    return () => controller.abort();
  }, [active, scope, refreshKey]);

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
    loading: active && (!current || current.refreshKey !== refreshKey),
    partial: current?.partial ?? false,
  };
}
