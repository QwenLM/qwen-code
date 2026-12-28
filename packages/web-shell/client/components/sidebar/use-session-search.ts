/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { sessionMatchesGitQuery, sessionMatchesSource } from './sessionSearch';
import { rememberSessionDisplayName } from '../../session-catalog/session-catalog-store';

export interface SessionSearchEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
  snippet?: string;
}

export type SessionSearchScope = 'all' | 'current';

export interface SessionSearchProgress {
  stage: 'metadata' | 'content';
  completedWorkspaces: number;
  totalWorkspaces: number;
  activeWorkspace?: string;
  scannedFiles?: number;
  totalFiles?: number;
  /** Workspaces whose native scan hit its deadline; their results are partial. */
  timedOutWorkspaces: string[];
  /** Workspaces with more session files than the per-workspace scan cap. */
  truncatedWorkspaces: string[];
}

export interface SessionSearchOptions {
  client: DaemonClient | undefined;
  workspaces: readonly {
    cwd: string;
    trusted?: boolean;
    displayName?: string;
    ssh?: DaemonWorkspaceCapability['ssh'];
    primary?: boolean;
  }[];
  initialSessions: readonly DaemonSessionSummary[];
  primaryWorkspaceCwd?: string;
  includeStandalone: boolean;
  source?: string;
  organizationEnabled: boolean;
  qualified: boolean;
  sortBy?: 'createdAt' | 'recencyAt';
  /** Daemon advertises `session_search_stream`. */
  streamingSupported?: boolean;
  scope?: SessionSearchScope;
  /**
   * Order-insensitive catalog membership (reload token + sorted session ids).
   * A change merges fresh catalog rows in place and drops the metadata page
   * cache; it deliberately does NOT abort an in-flight search, because the
   * sidebar polls it continuously while the user is typing.
   */
  catalogKey: string;
  query: string;
  /**
   * Workspace cwds whose sessions pass the needle filter even when their
   * text fields do not match the query (workspace-name narrowing, #17142).
   * Must stay a subset of the fetched set: trusted workspaces, narrowed to
   * the primary one when qualified is false.
   */
  exemptCwds?: readonly string[];
}

function matchesSource(entry: SessionSearchEntry, source: string | undefined) {
  return entry.workspaceCwd === undefined
    ? source === undefined || source === 'default' || source === 'standalone'
    : sessionMatchesSource(entry.session, source);
}

const entryId = (entry: SessionSearchEntry) =>
  JSON.stringify([entry.workspaceCwd, entry.session.sessionId]);

function pushUnique(list: string[], value: string) {
  if (!list.includes(value)) list.push(value);
}

function isWorkspaceBatchRefused(error: DaemonHttpError): boolean {
  if (error.status !== 400) return false;
  if (
    typeof error.body === 'object' &&
    error.body !== null &&
    'code' in error.body
  ) {
    return (
      (error.body as { code?: unknown }).code === 'invalid_search_workspaces'
    );
  }
  return error.message.includes('invalid_search_workspaces');
}

export function useSessionSearch({
  client,
  workspaces,
  initialSessions,
  primaryWorkspaceCwd,
  includeStandalone,
  source,
  organizationEnabled,
  qualified,
  sortBy,
  streamingSupported = false,
  scope = 'all',
  catalogKey,
  query,
  exemptCwds,
}: SessionSearchOptions) {
  const workspaceKey = JSON.stringify(
    [
      ...new Set(
        workspaces
          .filter((item) => item.trusted !== false)
          .map((item) => item.cwd),
      ),
    ].sort(),
  );
  let normalizedQuery = query.trim().slice(0, 200);
  if (/[\uD800-\uDBFF]$/.test(normalizedQuery)) {
    normalizedQuery = normalizedQuery.slice(0, -1);
  }
  const [attempt, setAttempt] = useState(0);
  const [stoppedKey, setStoppedKey] = useState<string>();
  // catalogKey is intentionally absent from the search key: a background
  // catalog poll must merge in place, not abort and re-crawl mid-search.
  const key = JSON.stringify([
    workspaceKey,
    primaryWorkspaceCwd,
    includeStandalone,
    source,
    organizationEnabled,
    qualified,
    sortBy,
    streamingSupported,
    scope,
    normalizedQuery,
    [...new Set(exemptCwds ?? [])].sort(),
    attempt,
  ]);
  const [state, setState] = useState<{
    key: string;
    client: DaemonClient | undefined;
    entries: SessionSearchEntry[];
    loading: boolean;
    failed: boolean;
    progress?: SessionSearchProgress;
  }>();
  const stopRef = useRef<(() => void) | undefined>(undefined);
  /**
   * Complete metadata crawls already fetched for this dialog, keyed by
   * workspace and list options. Typing a longer query reuses them instead of
   * re-crawling every page of every workspace.
   */
  const pageCacheRef = useRef(
    new Map<string, { sessions: DaemonSessionSummary[]; failed: boolean }>(),
  );
  // A crawl must not publish the pre-poll snapshot it completed while the
  // catalog was being replaced. Bump the guard in the same effect that resets
  // the cache; this does not abort an in-flight crawl.
  const crawlGenerationRef = useRef(0);
  useEffect(() => {
    pageCacheRef.current.clear();
    crawlGenerationRef.current++;
  }, [catalogKey, attempt]);

  useEffect(() => {
    // A stop belongs only to the key it interrupted. Returning to that key is
    // a fresh run, so clear the marker or completed results stay "stopped".
    setStoppedKey(undefined);
    const controller = new AbortController();
    stopRef.current = () => controller.abort();
    const allCwds = (JSON.parse(workspaceKey) as string[]).filter(
      (cwd) => qualified || cwd === primaryWorkspaceCwd,
    );
    const ordered =
      primaryWorkspaceCwd && allCwds.includes(primaryWorkspaceCwd)
        ? [
            primaryWorkspaceCwd,
            ...allCwds.filter((cwd) => cwd !== primaryWorkspaceCwd),
          ]
        : allCwds;
    const cwds =
      scope === 'current'
        ? ordered.filter((cwd) => cwd === primaryWorkspaceCwd)
        : ordered;
    const entries = new Map<string, SessionSearchEntry>();
    let failed = false;
    let standaloneFailed = false;
    const progress: SessionSearchProgress = {
      stage: 'metadata',
      completedWorkspaces: 0,
      totalWorkspaces: cwds.length,
      timedOutWorkspaces: [],
      truncatedWorkspaces: [],
    };
    const publish = (loading: boolean) => {
      if (!controller.signal.aborted) {
        setState({
          key,
          client,
          entries: [...entries.values()],
          loading,
          failed,
          progress: normalizedQuery
            ? {
                ...progress,
                timedOutWorkspaces: [...progress.timedOutWorkspaces],
                truncatedWorkspaces: [...progress.truncatedWorkspaces],
              }
            : undefined,
        });
      }
    };
    const add = (entry: SessionSearchEntry) => {
      if (client) {
        rememberSessionDisplayName(
          client,
          entry.session.sessionId,
          entry.session.displayName,
          entry.workspaceCwd ?? entry.session.workspaceCwd,
        );
      }
      if (entry.session.isArchived || !matchesSource(entry, source)) return;
      const id = entryId(entry);
      const previous = entries.get(id);
      entries.set(id, {
        ...previous,
        ...entry,
        snippet: entry.snippet ?? previous?.snippet,
      });
    };
    publish(Boolean(client));

    const listOptions = {
      pageSize: 50,
      ...(sortBy ? { sortBy } : {}),
      ...(organizationEnabled
        ? {
            archiveState: 'active' as const,
            view: 'organized' as const,
            group: 'all',
          }
        : {}),
    };

    const fullSearch = Array.from(normalizedQuery).length >= 2;
    const runStandalone = async () => {
      if (
        !client ||
        scope !== 'all' ||
        !includeStandalone ||
        typeof client.listStandaloneSessionsPage !== 'function'
      ) {
        return;
      }
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await client.listStandaloneSessionsPage(
          {
            pageSize: 50,
            ...(sortBy ? { sortBy } : {}),
            ...(organizationEnabled ? { archiveState: 'active' as const } : {}),
            ...(cursor ? { cursor } : {}),
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        for (const session of page.sessions) add({ session });
        if (page.liveMergeFailed || page.truncated) {
          standaloneFailed = true;
          failed = true;
        }
        publish(true);
        cursor = page.nextCursor;
        if (!fullSearch || !cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      } while (!controller.signal.aborted);
    };

    const runLegacy = async (withStandalone = true) => {
      if (!client) return;
      const hasContentSearch =
        fullSearch && typeof client.searchWorkspaceSessions === 'function';
      let metadataDone = 0;
      let contentDone = 0;
      const markMetadataDone = () => {
        metadataDone++;
        if (hasContentSearch && metadataDone >= cwds.length) {
          progress.stage = 'content';
          progress.completedWorkspaces = contentDone;
        } else {
          progress.completedWorkspaces = metadataDone;
        }
        publish(true);
      };
      const tasks = cwds.map(async (cwd) => {
        try {
          if (typeof client.listWorkspaceSessionsPage !== 'function') return;
          // The write is allowed only in the generation this crawl STARTED in,
          // never the (possibly later) generation it finished in.
          const crawlGeneration = crawlGenerationRef.current;
          const cacheKey = JSON.stringify([cwd, listOptions, qualified]);
          // Short queries only show recent pages, not a cached full crawl.
          const cached = fullSearch
            ? pageCacheRef.current.get(cacheKey)
            : undefined;
          if (cached) {
            for (const session of cached.sessions)
              add({ session, workspaceCwd: cwd });
            if (cached.failed) failed = true;
            return;
          }
          const collected: DaemonSessionSummary[] = [];
          let workspaceFailed = false;
          let cursor: string | undefined;
          let reachedEnd = false;
          const cursors = new Set<string>();
          do {
            const options = { ...listOptions, ...(cursor ? { cursor } : {}) };
            const page = await (qualified
              ? client.workspaceByCwd(cwd).listWorkspaceSessionsPage(options, {
                  signal: controller.signal,
                })
              : client.listWorkspaceSessionsPage(cwd, options, {
                  signal: controller.signal,
                }));
            if (controller.signal.aborted) return;
            for (const session of page.sessions) {
              collected.push(session);
              add({ session, workspaceCwd: cwd });
            }
            if (page.liveMergeFailed || page.truncated) workspaceFailed = true;
            publish(true);
            cursor = page.nextCursor;
            if (!cursor || cursors.has(cursor)) {
              reachedEnd = true;
              break;
            }
            if (!fullSearch) break;
            cursors.add(cursor);
          } while (!controller.signal.aborted);
          if (
            fullSearch &&
            reachedEnd &&
            !controller.signal.aborted &&
            crawlGenerationRef.current === crawlGeneration
          ) {
            pageCacheRef.current.set(cacheKey, {
              sessions: collected,
              failed: workspaceFailed,
            });
          }
          if (workspaceFailed) failed = true;
        } finally {
          if (!controller.signal.aborted) markMetadataDone();
        }
      });
      if (
        withStandalone &&
        scope === 'all' &&
        includeStandalone &&
        typeof client.listStandaloneSessionsPage === 'function'
      ) {
        tasks.push(runStandalone());
      }
      if (hasContentSearch) {
        tasks.push(
          ...cwds.map(async (cwd) => {
            try {
              const result = await client.searchWorkspaceSessions(
                cwd,
                normalizedQuery,
                {
                  signal: controller.signal,
                },
              );
              if (controller.signal.aborted) return;
              for (const hit of result.results)
                add({ ...hit, workspaceCwd: cwd });
              if (result.timedOut) pushUnique(progress.timedOutWorkspaces, cwd);
              if (result.truncated)
                pushUnique(progress.truncatedWorkspaces, cwd);
              publish(true);
            } catch (error) {
              // A daemon too old for the content-search route answers 404
              // (501 for an unimplemented route). That is a supported legacy
              // configuration, not a partial failure: degrade to local-only.
              if (
                error instanceof DaemonHttpError &&
                (error.status === 404 || error.status === 501)
              )
                return;
              throw error;
            } finally {
              if (!controller.signal.aborted) {
                contentDone++;
                if (progress.stage === 'content') {
                  progress.completedWorkspaces = contentDone;
                  publish(true);
                }
              }
            }
          }),
        );
      }
      await Promise.all(
        tasks.map(async (task) => {
          try {
            await task;
          } catch {
            failed = true;
          }
        }),
      );
      publish(false);
    };

    const runStreaming = async () => {
      if (!client || typeof client.searchSessionsStream !== 'function') {
        await runLegacy();
        return;
      }
      // Never omit `workspaces` when the allowed set is empty (for example,
      // "Current workspace" while the primary is untrusted or unresolved):
      // omitting the field tells the daemon to search every registered workspace.
      if (cwds.length === 0) {
        try {
          await runStandalone();
        } catch {
          failed = true;
        }
        publish(false);
        return;
      }
      const standaloneTask =
        scope === 'all' &&
        includeStandalone &&
        typeof client.listStandaloneSessionsPage === 'function'
          ? runStandalone().catch(() => {
              standaloneFailed = true;
              failed = true;
            })
          : undefined;
      try {
        for await (const event of client.searchSessionsStream(
          {
            q: normalizedQuery,
            workspaces: cwds,
            ...(source ? { sourceType: source } : {}),
          },
          { signal: controller.signal },
        )) {
          if (controller.signal.aborted) return;
          switch (event.type) {
            case 'start':
              progress.totalWorkspaces = event.totalWorkspaces;
              break;
            case 'metadata_hits':
            case 'content_hit':
              add({
                session: event.session,
                workspaceCwd: event.workspaceCwd,
                ...(event.snippet !== undefined
                  ? { snippet: event.snippet }
                  : {}),
              });
              break;
            case 'progress':
              progress.stage = event.stage;
              progress.completedWorkspaces = event.completedWorkspaces;
              progress.totalWorkspaces = event.totalWorkspaces;
              progress.activeWorkspace = event.activeWorkspace;
              progress.scannedFiles = event.scannedFiles;
              progress.totalFiles = event.totalFiles;
              break;
            case 'workspace_done':
              if (event.timedOut)
                pushUnique(progress.timedOutWorkspaces, event.workspaceCwd);
              if (event.truncated)
                pushUnique(progress.truncatedWorkspaces, event.workspaceCwd);
              if (event.error) {
                failed = true;
              }
              break;
            case 'error':
              failed = true;
              break;
            default:
              break;
          }
          publish(true);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        // Degrade to the legacy path when the route is missing (404/501) or
        // refuses the workspace batch size (400 invalid_search_workspaces).
        if (
          error instanceof DaemonHttpError &&
          (error.status === 404 ||
            error.status === 501 ||
            isWorkspaceBatchRefused(error))
        ) {
          await standaloneTask;
          failed = standaloneFailed;
          progress.stage = 'metadata';
          progress.completedWorkspaces = 0;
          progress.totalWorkspaces = cwds.length;
          progress.activeWorkspace = undefined;
          progress.scannedFiles = undefined;
          progress.totalFiles = undefined;
          progress.timedOutWorkspaces = [];
          progress.truncatedWorkspaces = [];
          await runLegacy(!standaloneTask);
          return;
        }
        failed = true;
      }
      await standaloneTask;
      publish(false);
    };

    // Keep the streaming path behind the same two-character floor as legacy
    // content search; one keystroke must not start a catalog-wide crawl.
    const useStreaming = streamingSupported && fullSearch;
    const timer = setTimeout(
      () => void (useStreaming ? runStreaming() : runLegacy()),
      normalizedQuery ? 300 : 0,
    );
    stopRef.current = () => {
      clearTimeout(timer);
      controller.abort();
    };
    return () => {
      clearTimeout(timer);
      stopRef.current = undefined;
      controller.abort();
    };
  }, [
    client,
    key,
    workspaceKey,
    primaryWorkspaceCwd,
    includeStandalone,
    source,
    organizationEnabled,
    qualified,
    sortBy,
    streamingSupported,
    scope,
    normalizedQuery,
  ]);

  const allowed = new Set(JSON.parse(workspaceKey) as string[]);
  const current =
    state?.key === key && state.client === client ? state : undefined;
  // A stop belongs to the query it stopped; typing a new query starts fresh.
  const stopped = stoppedKey === key;
  const merged = new Map<string, SessionSearchEntry>();
  for (const entry of current?.entries ?? []) {
    merged.set(entryId(entry), entry);
  }
  // The freshly polled catalog wins over a query-time snapshot so an
  // archiving or rename is honoured while the dialog is open; keep the
  // content-search snippet the snapshot contributed.
  for (const session of initialSessions) {
    const cwd = session.workspaceCwd || primaryWorkspaceCwd;
    if (
      !cwd ||
      !allowed.has(cwd) ||
      (!qualified && cwd !== primaryWorkspaceCwd) ||
      (scope === 'current' && cwd !== primaryWorkspaceCwd)
    )
      continue;
    const id = JSON.stringify([cwd, session.sessionId]);
    merged.set(id, {
      session,
      workspaceCwd: cwd,
      snippet: merged.get(id)?.snippet,
    });
  }
  const needle = normalizedQuery.toLowerCase();
  const exemptCwdSet = new Set(exemptCwds ?? []);
  const entries = [...merged.values()]
    .filter(
      (entry) =>
        !entry.session.isArchived &&
        matchesSource(entry, source) &&
        ((entry.workspaceCwd !== undefined &&
          exemptCwdSet.has(entry.workspaceCwd)) ||
          !needle ||
          entry.snippet !== undefined ||
          entry.session.displayName?.toLowerCase().includes(needle) ||
          entry.session.sessionId.toLowerCase().includes(needle) ||
          sessionMatchesGitQuery(entry.session, needle)),
    )
    .sort((a, b) => {
      const time = (session: DaemonSessionSummary) =>
        Date.parse(session[sortBy ?? 'updatedAt'] ?? session.createdAt ?? '') ||
        0;
      const difference = time(b.session) - time(a.session);
      if (difference || sortBy !== 'createdAt') return difference;
      return (
        a.session.sessionId.localeCompare(b.session.sessionId) ||
        (a.workspaceCwd ?? '').localeCompare(b.workspaceCwd ?? '')
      );
    });
  return {
    entries,
    loading: current?.loading ?? Boolean(client),
    failed: current?.failed ?? false,
    progress: current?.progress,
    stopped,
    retry: () => {
      setStoppedKey(undefined);
      setAttempt((value) => value + 1);
    },
    stop: () => {
      stopRef.current?.();
      setStoppedKey(key);
      setState((previous) =>
        previous ? { ...previous, loading: false } : previous,
      );
    },
  };
}
