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
import {
  getSessionCatalogStore,
  isCompatibleWorkspaceOptions,
} from '../../session-catalog/session-catalog-store';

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
  loaded?: readonly SessionActionCatalogEntry[];
  refreshKey?: number;
  standaloneRefreshKey?: number;
}

export interface SessionActionCatalogEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
  stale?: boolean;
}

const PAGE_OPTIONS = { archiveState: 'active', pageSize: 100 } as const;
const CONCURRENCY = 4;

type SourceRows = Map<string, DaemonSessionSummary>;

type SidebarSnapshot = Map<string | undefined, SourceRows>;

function belongsTo(session: DaemonSessionSummary, cwd?: string) {
  return cwd
    ? session.workspaceCwd === cwd && session.sourceType !== 'standalone'
    : session.sourceType === 'standalone';
}

interface Update {
  sessions: DaemonSessionSummary[];
  sidebar?: SourceRows;
  walkSidebar?: SourceRows;
  complete: boolean;
  fromSubscription?: boolean;
  reusedHead?: boolean;
  reusedIds?: Set<string>;
}

interface Source {
  complete: boolean;
  lastCompleteCache?: SourceRows;
  rows: SourceRows;
  sidebar: SourceRows;
  reused: Set<string>;
}

function applyUpdate(
  previous: Source | undefined,
  update: Update,
  cached?: SourceRows,
): Source {
  const rows = new Map(update.complete ? undefined : previous?.rows);
  const reused = new Set(update.complete ? undefined : previous?.reused);
  // A fresh complete walk supersedes the sidebar rows it began with, while a
  // reused cache, partial page, or failure must keep uncovered sidebar rows.
  const memberBaseline =
    update.fromSubscription || (update.complete && !update.reusedHead)
      ? update.walkSidebar
      : previous?.sidebar;
  const sidebar = new Map(update.complete ? memberBaseline : previous?.sidebar);
  for (const session of update.sessions) {
    const id = session.sessionId;
    const prior = rows.get(id) ?? previous?.rows.get(id);
    const fromCache = update.reusedIds?.has(id) ?? false;
    rows.set(
      id,
      prior
        ? mergeActionSummary(prior, session, fromCache ? undefined : 'server')
        : session,
    );
    if (fromCache) reused.add(id);
    else reused.delete(id);
    const visible =
      session.prs === undefined && prior
        ? previous?.sidebar.get(id)
        : update.sidebar?.get(id);
    if (visible) sidebar.set(id, visible);
    else sidebar.delete(id);
  }
  return {
    rows,
    sidebar,
    reused,
    complete: update.complete,
    lastCompleteCache: update.complete ? cached : previous?.lastCompleteCache,
  };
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
  loaded,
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
    rows: Map<string | undefined, Source>;
    partial: boolean;
  }>();
  const active = standalone || scope.cwds.size > 0;
  const refreshStandalone = useRef<(() => void) | undefined>(undefined);

  // Live patches retain the PR array. Compare against the bindings visible
  // when a read began, not the sidebar visible when its last page resolves.
  const sidebar = useRef<SidebarSnapshot>(new Map());
  const cached = useRef<SidebarSnapshot>(new Map());
  useEffect(() => {
    const snapshot: SidebarSnapshot = new Map();
    for (const { workspaceCwd, session } of loaded ?? []) {
      const source =
        snapshot.get(workspaceCwd) ?? new Map<string, DaemonSessionSummary>();
      source.set(session.sessionId, session);
      snapshot.set(workspaceCwd, source);
    }
    cached.current = snapshot;
  }, [loaded]);
  const sidebarHistory = useRef<{
    client: DaemonClient | undefined;
    entries: Array<{ seq: number; snapshot: SidebarSnapshot }>;
  }>({ client: undefined, entries: [] });
  useEffect(() => {
    const snapshot: SidebarSnapshot = new Map();
    function record(cwd: string | undefined, session: DaemonSessionSummary) {
      const source =
        snapshot.get(cwd) ?? new Map<string, DaemonSessionSummary>();
      source.set(session.sessionId, session);
      snapshot.set(cwd, source);
    }
    if (active) {
      for (const s of sessions ?? [])
        if (
          s.workspaceCwd &&
          scope.cwds.has(s.workspaceCwd) &&
          belongsTo(s, s.workspaceCwd)
        )
          record(s.workspaceCwd, s);
      if (standalone)
        for (const s of standaloneSessions ?? [])
          if (belongsTo(s)) record(undefined, s);
    }
    sidebar.current = snapshot;
    const history = sidebarHistory.current;
    if (!active) {
      history.client = scope.client;
      history.entries = [];
      return;
    }
    const store = getSessionCatalogStore(scope.client);
    const seq = store.getWorkspaceRequestSequence();
    if (history.client !== scope.client) {
      history.client = scope.client;
      history.entries = [{ seq, snapshot }];
    } else {
      const last = history.entries[history.entries.length - 1];
      if (last && last.seq === seq) last.snapshot = snapshot;
      else {
        history.entries.push({ seq, snapshot });
        // A delayed head needs the last snapshot strictly before its enqueue,
        // not the oldest snapshot left after unrelated workspaces refresh.
        if (history.entries.length > 128) {
          const requests = store.getPendingHeadSequences(scope.cwds);
          let index = 0;
          history.entries = history.entries.filter(({ seq }, i, entries) => {
            const next = entries[i + 1];
            while (index < requests.length && requests[index]! <= seq) index++;
            return (
              !next || (index < requests.length && requests[index]! <= next.seq)
            );
          });
        }
      }
    }
  }, [active, scope, sessions, standalone, standaloneSessions]);

  // The shared store is keyed by client, not by the host's authorization epoch.
  const cacheOwners = useRef(new WeakMap<DaemonClient, string | null>());
  const lastRefreshKey = useRef<number | undefined>(0);
  useEffect(() => {
    const owner = cacheOwners.current.get(scope.client);
    const sameOwner = owner === undefined || owner === scope.scopeKey;
    cacheOwners.current.set(scope.client, sameOwner ? scope.scopeKey : null);
    if (!active) {
      setResult(undefined);
      return;
    }
    const refreshed =
      Boolean(refreshKey) && lastRefreshKey.current !== refreshKey;
    lastRefreshKey.current = refreshKey;
    const controller = new AbortController();
    const { signal } = controller;
    const store = getSessionCatalogStore(scope.client);
    const incomplete = new Set<string | undefined>();
    const ids = new Map<string, Set<string>>();
    // null requests a full read even when every live ID is already known.
    let pending = new Map<string | undefined, Set<string> | null>();
    // A newer head can land while an older walk is still paging. A complete
    // head supersedes that walk; partial heads keep their fresher rows while
    // allowing a complete walk to still drop absent stale rows.
    const walking = new Map<
      string | undefined,
      {
        covered: Map<
          string,
          { session: DaemonSessionSummary; sidebar?: DaemonSessionSummary }
        >;
        degraded: boolean;
      }
    >();
    const scanStart = new Map<string, number>();
    let running = false;

    function sidebarBefore(sequence: number, cwd: string) {
      const history = sidebarHistory.current;
      if (history.client !== scope.client) return undefined;
      for (let i = history.entries.length - 1; i >= 0; i -= 1) {
        if (history.entries[i]!.seq < sequence) {
          return history.entries[i]!.snapshot.get(cwd);
        }
      }
      return undefined;
    }

    function publish(
      updates: Map<string | undefined, Update>,
      baseline = cached.current,
    ) {
      for (const [cwd, update] of updates) {
        if (!cwd) continue;
        const known = update.complete
          ? new Set<string>()
          : (ids.get(cwd) ?? new Set<string>());
        for (const session of update.sessions) known.add(session.sessionId);
        ids.set(cwd, known);
      }
      const partial = incomplete.size > 0;
      const refreshing = running;
      setResult((previous) => {
        const rows = new Map(
          previous?.scope === scope ? previous.rows : undefined,
        );
        for (const [cwd, update] of updates)
          rows.set(cwd, applyUpdate(rows.get(cwd), update, baseline.get(cwd)));
        return { scope, refreshKey, rows, partial, refreshing };
      });
    }

    async function scan(initial = false) {
      if (running || signal.aborted) return;
      const sources: Array<string | undefined> = [];
      if (initial) {
        sources.push(...scope.cwds);
        if (scope.standalone) sources.push(undefined);
      }
      // A signal during pagination may already be covered by the completed walk.
      for (const [cwd, candidates] of pending) {
        if (
          !cwd ||
          !candidates ||
          [...candidates].some((id) => !ids.get(cwd)?.has(id))
        )
          sources.push(cwd);
      }
      const batch = pending;
      pending = new Map();
      if (!sources.length) return;
      running = true;
      if (!initial)
        setResult((previous) =>
          previous?.scope === scope
            ? { ...previous, refreshing: true }
            : previous,
        );
      // Capture member baseline once at walk start so queued sources beyond
      // CONCURRENCY do not absorb rows added while earlier sources are paging.
      const walkStartSidebar = sidebar.current;
      const walkStartCache = cached.current;
      const archiveRevision = store.getArchiveMarkRevision();
      const queue = sources.values();
      const pages = new Map<string | undefined, Update>();
      async function worker() {
        for (const workspaceCwd of queue) {
          if (signal.aborted) return;
          const entries: DaemonSessionSummary[] = [];
          walking.set(workspaceCwd, { covered: new Map(), degraded: false });
          const forceRead =
            !!workspaceCwd &&
            (batch.get(workspaceCwd) === null ||
              pending.get(workspaceCwd) === null);
          if (workspaceCwd) {
            if (forceRead) pending.delete(workspaceCwd);
            scanStart.set(workspaceCwd, store.getWorkspaceRequestSequence());
          }
          const update: Update = {
            sessions: entries,
            sidebar: sidebar.current.get(workspaceCwd),
            walkSidebar: walkStartSidebar.get(workspaceCwd),
            fromSubscription: forceRead,
            complete: true,
            reusedHead: false,
            reusedIds: undefined,
          };
          pages.set(workspaceCwd, update);
          const seen = new Set<string>();
          let cursor: string | undefined;
          try {
            do {
              // The shared reuse lookup matches heads only, even given a cursor.
              const head =
                initial &&
                workspaceCwd &&
                !forceRead &&
                !cursor &&
                sameOwner &&
                !refreshed
                  ? await store.getFreshOrInFlightWorkspacePage(
                      workspaceCwd,
                      scope.workspaceOptions,
                      1_500,
                      signal,
                      'qualified',
                    )
                  : undefined;
              if (head) update.reusedHead = true;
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
              if (!walking.has(workspaceCwd)) break;
              if (page.truncated || page.liveMergeFailed)
                update.complete = false;
              for (const session of page.sessions) {
                if (belongsTo(session, workspaceCwd)) {
                  entries.push(session);
                  if (head) {
                    update.reusedIds ??= new Set();
                    update.reusedIds.add(session.sessionId);
                  }
                } else update.complete = false;
              }
              cursor = page.nextCursor;
              if (cursor && seen.has(cursor)) {
                update.complete = false;
                break;
              }
              if (cursor) seen.add(cursor);
            } while (cursor);
          } catch {
            update.complete = false;
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker),
      );
      if (signal.aborted) return;
      for (const [cwd, update] of pages) {
        const walk = walking.get(cwd);
        if (!walk) {
          pages.delete(cwd);
          continue;
        }
        if (update.complete && !walk.degraded) incomplete.delete(cwd);
        else incomplete.add(cwd);
        if (walk.degraded) {
          update.sessions = update.sessions.filter(
            (s) => !walk.covered.has(s.sessionId),
          );
          update.complete = false;
        } else if (walk.covered.size) {
          const combined = new Map<string, DaemonSessionSummary>();
          const mergedSidebar = new Map(update.sidebar);
          for (const [id, item] of walk.covered) {
            combined.set(id, item.session);
            update.reusedIds?.delete(id);
            if (item.sidebar) mergedSidebar.set(id, item.sidebar);
            else mergedSidebar.delete(id);
          }
          for (const s of update.sessions) {
            if (!combined.has(s.sessionId)) combined.set(s.sessionId, s);
          }
          update.sessions = [...combined.values()];
          update.sidebar = mergedSidebar;
        }
      }
      walking.clear();
      running = false;
      for (const [cwd, update] of pages) {
        if (!update.complete) continue;
        const fresh = update.reusedIds
          ? update.sessions.filter(
              (row) => !update.reusedIds?.has(row.sessionId),
            )
          : update.sessions;
        store.reconcileActiveSessions(fresh, archiveRevision, cwd);
      }
      publish(pages, walkStartCache);
      if (pending.size) void scan();
    }
    function refresh(cwd?: string, candidates?: string[]) {
      const queued = pending.get(cwd);
      pending.set(
        cwd,
        candidates && queued !== null
          ? new Set([...(queued ?? []), ...candidates])
          : null,
      );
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
        store.subscribeQualifiedWorkspaceHead(
          cwd,
          (page, sequence, options) => {
            if (signal.aborted || sequence <= (scanStart.get(cwd) ?? 0)) return;
            // Filtered, grouped, or differently sorted sidebar heads cannot
            // certify the queue's rows; re-read the workspace unfiltered.
            if (
              !isCompatibleWorkspaceOptions(options, scope.workspaceOptions)
            ) {
              refresh(cwd);
              return;
            }
            const sessions = page.sessions.filter((s) => belongsTo(s, cwd));
            const degraded =
              page.truncated ||
              page.liveMergeFailed ||
              sessions.length !== page.sessions.length;
            const complete = !page.nextCursor && !degraded;
            const requestSidebar = sidebarBefore(sequence, cwd);
            if (complete) {
              walking.delete(cwd);
              incomplete.delete(cwd);
              scanStart.set(cwd, Math.max(scanStart.get(cwd) ?? 0, sequence));
            } else {
              if (degraded) incomplete.add(cwd);
              const walk = walking.get(cwd);
              if (walk) {
                walk.degraded ||= degraded;
                for (const session of sessions) {
                  const id = session.sessionId;
                  const prior = walk.covered.get(id);
                  walk.covered.set(id, {
                    session: prior
                      ? mergeActionSummary(prior.session, session, 'server')
                      : session,
                    sidebar:
                      session.prs === undefined && prior
                        ? prior.sidebar
                        : requestSidebar?.get(id),
                  });
                }
              }
            }
            const update: Update = {
              sessions,
              complete,
              fromSubscription: true,
              sidebar: requestSidebar,
              walkSidebar: requestSidebar,
            };
            publish(new Map([[cwd, update]]));
          },
        ),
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
      rows.set(cwd, new Map(current?.rows.get(cwd)?.rows));
    if (scope.standalone)
      rows.set(undefined, new Map(current?.rows.get(undefined)?.rows));
    function overlay(
      cwd: string | undefined,
      session: DaemonSessionSummary,
      remembered = false,
    ) {
      const source = rows.get(cwd);
      if (!source) return;
      const id = session.sessionId;
      const prior = source.get(id);
      const baseline = current?.rows.get(cwd)?.sidebar.get(id);
      const fromCache = current?.rows.get(cwd)?.reused.has(id) ?? false;
      // A metadata patch cannot restore membership removed by a complete page.
      if (
        !prior &&
        baseline &&
        !session.isArchived &&
        baseline.updatedAt === session.updatedAt
      )
        return;
      source.set(
        id,
        prior
          ? mergeActionSummary(
              prior,
              session,
              remembered || baseline?.prs === session.prs
                ? fromCache
                  ? undefined
                  : 'previous'
                : 'incoming',
            )
          : session,
      );
    }
    const previous = archives?.scope === scope ? archives.entries : [];
    for (const { workspaceCwd, session } of previous)
      overlay(workspaceCwd, session, true);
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
    return { entries, archived, changed, rows };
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
    // Cached-only rows can fill a failed or pending workspace walk, but never
    // replace a returned row or revive one a complete walk excluded.
    const fallback = loaded?.filter(
      ({ workspaceCwd, session }) =>
        workspaceCwd &&
        scope.cwds.has(workspaceCwd) &&
        belongsTo(session, workspaceCwd) &&
        !session.isArchived &&
        !current?.rows.get(workspaceCwd)?.complete &&
        !current?.rows
          .get(workspaceCwd)
          ?.lastCompleteCache?.has(session.sessionId) &&
        !merged.rows.get(workspaceCwd)?.has(session.sessionId),
    );
    const known = fallback?.length
      ? merged.entries.concat(fallback)
      : merged.entries;
    return known.filter(
      ({ session, workspaceCwd }) =>
        !store.isSessionDeleted(session.sessionId, workspaceCwd) &&
        !store.isSessionArchived(session.sessionId, workspaceCwd),
    );
  }, [merged, store, revision, loaded, scope, current]);
  return {
    entries,
    loading:
      active &&
      (!current || current.refreshing || current.refreshKey !== refreshKey),
    partial: current?.partial ?? false,
  };
}
