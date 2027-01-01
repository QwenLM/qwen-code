/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionPrActivity,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { canonicalSessionPrBindingUrl } from '../../utils/pr-command';
import {
  appendUniqueSession,
  indexPrActivitiesFromLinks,
  indexPrActivitiesFromSessions,
  indexPrLinksFromSessions,
  indexPrSessionLinks,
  mergePrActivityMaps,
  mergePrSessionLinkMaps,
  shortSessionLabel,
  type LinkedPrSession,
} from './github-prs-session-links';

const WORKSPACE_SESSION_PAGE_LIMIT = 10;

function isSessionSummary(value: unknown): value is DaemonSessionSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const session = value as { sessionId?: unknown };
  return typeof session.sessionId === 'string' && session.sessionId.length > 0;
}

function mergeObservedSession(
  prior: DaemonSessionSummary | undefined,
  observed: DaemonSessionSummary,
  preserveUnknownFields: boolean,
): DaemonSessionSummary {
  if (!prior) return observed;
  if (!preserveUnknownFields) {
    return {
      ...observed,
      ...(observed.prs === undefined && prior.prs !== undefined
        ? { prs: prior.prs }
        : {}),
    };
  }
  return {
    ...prior,
    ...observed,
    ...(observed.prs === undefined && prior.prs !== undefined
      ? { prs: prior.prs }
      : {}),
    ...(observed.worktree === undefined && prior.worktree !== undefined
      ? { worktree: prior.worktree }
      : {}),
    ...(observed.branch === undefined && prior.branch !== undefined
      ? { branch: prior.branch }
      : {}),
  };
}

/**
 * Daemon-only hook: indexes the current workspace's session↔PR links through
 * `useWorkspace`. Kept out of the daemon-free `github-prs-session-links` module
 * so the Managed host can import the pure link helpers without the daemon SDK.
 */
export function useWorkspacePrSessionLinks(
  workspaceCwd: string,
  refreshNonce = 0,
) {
  const workspace = useWorkspace();
  const client = workspace.client;
  const listPrLinks = workspace.actions?.listPrLinks;
  const [linksByPrUrl, setLinksByPrUrl] = useState<
    ReadonlyMap<string, readonly LinkedPrSession[]>
  >(() => new Map());
  const [activityByPrUrl, setActivityByPrUrl] = useState<
    ReadonlyMap<string, DaemonSessionPrActivity>
  >(() => new Map());
  const [snapshot, setSnapshot] = useState<{
    client: typeof client;
    workspaceCwd: string;
    sessions?: readonly DaemonSessionSummary[];
    complete?: boolean;
  }>();
  const journalLinksRef = useRef<
    ReadonlyMap<string, readonly LinkedPrSession[]>
  >(new Map());
  const journalActivityRef = useRef<
    ReadonlyMap<string, DaemonSessionPrActivity>
  >(new Map());
  const journalLinkKindsRef = useRef<Map<string, 'binding' | 'verify'>>(
    new Map(),
  );
  const sessionLinksRef = useRef<
    ReadonlyMap<string, readonly LinkedPrSession[]>
  >(new Map());
  const sessionActivityRef = useRef<
    ReadonlyMap<string, DaemonSessionPrActivity>
  >(new Map());
  const sessionCatalogRef = useRef<readonly DaemonSessionSummary[]>([]);
  const sessionTitlesRef = useRef<Map<string, string>>(new Map());
  const optimisticBoundSessionsRef = useRef<{
    workspaceCwd: string;
    entries: Array<{ key: string; sessionId: string; fresh: boolean }>;
  }>({ workspaceCwd, entries: [] });
  const scopeRef = useRef<{ client: typeof client; workspaceCwd: string }>({
    client,
    workspaceCwd,
  });

  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    if (
      scopeRef.current.client !== client ||
      scopeRef.current.workspaceCwd !== workspaceCwd
    ) {
      scopeRef.current = { client, workspaceCwd };
      optimisticBoundSessionsRef.current = { workspaceCwd, entries: [] };
      sessionTitlesRef.current = new Map();
      journalLinksRef.current = new Map();
      journalActivityRef.current = new Map();
      journalLinkKindsRef.current = new Map();
      sessionLinksRef.current = new Map();
      sessionActivityRef.current = new Map();
      sessionCatalogRef.current = [];
      setLinksByPrUrl(new Map());
      setActivityByPrUrl(new Map());
      setSnapshot(undefined);
    }
    const ws = client.workspaceByCwd(workspaceCwd);
    const prLinksPromise =
      typeof listPrLinks === 'function'
        ? Promise.resolve(listPrLinks(workspaceCwd))
            .then((value) => {
              const partial =
                (value as { partial?: boolean })?.partial === true;
              const bindingsPartial = (value as { bindingsPartial?: boolean })
                ?.bindingsPartial;
              const bindingsIncomplete =
                bindingsPartial === true ||
                (bindingsPartial === undefined && partial);
              return {
                ok: true,
                value: value ?? null,
                bindingsUsable: !bindingsIncomplete,
                bindingsIncomplete,
              };
            })
            .catch(() => ({
              ok: false,
              value: null,
              bindingsUsable: false,
              bindingsIncomplete: false,
            }))
        : Promise.resolve({
            ok: false,
            value: null,
            bindingsUsable: false,
            bindingsIncomplete: false,
          });
    const sessionsPromise: Promise<
      | {
          ok: true;
          value: {
            sessions: readonly DaemonSessionSummary[];
            complete: boolean;
            interrupted?: boolean;
          };
        }
      | { ok: false; value: null }
    > =
      typeof ws.listWorkspaceSessionsPage === 'function'
        ? (async () => {
            const sessions = new Map<string, DaemonSessionSummary>();
            const seenCursors = new Set<string>();
            let cursor: string | undefined;
            let complete = true;
            let interrupted = false;
            let pages = 0;
            for (;;) {
              if (cancelled) return { ok: false as const, value: null };
              if (pages >= WORKSPACE_SESSION_PAGE_LIMIT) {
                complete = false;
                break;
              }
              pages += 1;
              let page;
              try {
                page = await ws.listWorkspaceSessionsPage(
                  {
                    pageSize: 100,
                    ...(cursor !== undefined ? { cursor } : {}),
                  },
                  { signal: abortController.signal },
                );
              } catch {
                if (cursor === undefined) {
                  return { ok: false as const, value: null };
                }
                return {
                  ok: true as const,
                  value: {
                    sessions: [...sessions.values()],
                    complete: false,
                    interrupted: true,
                  },
                };
              }
              if (cancelled) return { ok: false as const, value: null };
              if (!page || !Array.isArray(page.sessions)) {
                if (cursor === undefined) {
                  return { ok: false as const, value: null };
                }
                return {
                  ok: true as const,
                  value: {
                    sessions: [...sessions.values()],
                    complete: false,
                    interrupted: true,
                  },
                };
              }
              for (const session of page.sessions) {
                if (!isSessionSummary(session)) {
                  complete = false;
                  continue;
                }
                sessions.set(session.sessionId, session);
              }
              if (page.truncated === true || page.liveMergeFailed === true) {
                complete = false;
              }
              const nextCursor = page.nextCursor;
              if (!nextCursor) break;
              if (seenCursors.has(nextCursor)) {
                complete = false;
                interrupted = true;
                break;
              }
              seenCursors.add(nextCursor);
              cursor = nextCursor;
            }
            return {
              ok: true as const,
              value: {
                sessions: [...sessions.values()],
                complete,
                ...(interrupted ? { interrupted: true } : {}),
              },
            };
          })()
        : typeof ws.listWorkspaceSessions === 'function'
          ? Promise.resolve(ws.listWorkspaceSessions({ pageSize: 100 }))
              .then((sessions) => {
                if (!Array.isArray(sessions)) {
                  return { ok: false as const, value: null };
                }
                const valid = sessions.filter(isSessionSummary);
                return {
                  ok: true as const,
                  value: {
                    sessions: valid,
                    complete: valid.length === sessions.length,
                  },
                };
              })
              .catch(() => ({ ok: false as const, value: null }))
          : Promise.resolve({ ok: false as const, value: null });

    void Promise.all([prLinksPromise, sessionsPromise])
      .then(([prLinksResult, sessionResult]) => {
        if (cancelled) return;
        const prLinksUsable = prLinksResult.ok && prLinksResult.bindingsUsable;
        const bindingsIncomplete = prLinksResult.bindingsIncomplete === true;
        const sessionsOk = sessionResult.ok;
        if (!prLinksUsable && !sessionsOk) return;
        const prLinksRes = prLinksUsable ? prLinksResult.value : null;
        const sessionsAuthoritative =
          sessionsOk &&
          sessionResult.value.complete === true &&
          !bindingsIncomplete;
        const sessions = sessionsOk ? sessionResult.value.sessions : [];
        if (sessionsOk) {
          const titles = new Map(sessionTitlesRef.current);
          for (const session of sessions) {
            if (typeof session.displayName === 'string') {
              const title = session.displayName.trim();
              if (title) titles.set(session.sessionId, title);
            }
          }
          sessionTitlesRef.current = titles;
          if (sessionsAuthoritative) {
            const priorById = new Map(
              sessionCatalogRef.current.map((session) => [
                session.sessionId,
                session,
              ]),
            );
            const merged = sessions.map((session) =>
              mergeObservedSession(
                priorById.get(session.sessionId),
                session,
                false,
              ),
            );
            sessionCatalogRef.current = merged;
            setSnapshot({
              client,
              workspaceCwd,
              sessions: merged,
              complete: true,
            });
          } else {
            const priorById = new Map(
              sessionCatalogRef.current.map((session) => [
                session.sessionId,
                session,
              ]),
            );
            let merged: DaemonSessionSummary[];
            if (sessionResult.value.complete === true) {
              merged = sessions.map((session) =>
                mergeObservedSession(
                  priorById.get(session.sessionId),
                  session,
                  false,
                ),
              );
            } else {
              const observed = new Map(
                sessions.map((session) => [session.sessionId, session]),
              );
              merged = sessionCatalogRef.current.map((session) => {
                const next = observed.get(session.sessionId);
                return next
                  ? mergeObservedSession(session, next, true)
                  : session;
              });
              const known = new Set(merged.map((session) => session.sessionId));
              for (const session of sessions) {
                if (known.has(session.sessionId)) continue;
                merged.push(session);
                known.add(session.sessionId);
              }
            }
            sessionCatalogRef.current = merged;
            setSnapshot((prev) =>
              prev &&
              prev.client === client &&
              prev.workspaceCwd === workspaceCwd &&
              prev.complete === true
                ? {
                    ...prev,
                    sessions: merged,
                    complete: !bindingsIncomplete,
                  }
                : prev,
            );
          }
          sessionLinksRef.current = indexPrLinksFromSessions(
            sessionCatalogRef.current,
          );
          sessionActivityRef.current = indexPrActivitiesFromSessions(
            sessionCatalogRef.current,
          );
        }
        const titles = sessionTitlesRef.current;
        if (prLinksUsable) {
          const rawLinksPartial = (
            prLinksRes as { linksPartial?: boolean } | null
          )?.linksPartial;
          const linksPartial =
            typeof rawLinksPartial === 'boolean'
              ? rawLinksPartial
              : (prLinksRes as { partial?: boolean } | null)?.partial === true;
          const nextKinds = new Map<string, 'binding' | 'verify'>();
          if (prLinksRes?.links) {
            for (const link of prLinksRes.links) {
              if (
                !link ||
                typeof link.url !== 'string' ||
                typeof link.sessionId !== 'string'
              ) {
                continue;
              }
              const key = canonicalSessionPrBindingUrl(link.url);
              if (!key) continue;
              nextKinds.set(
                `${key}\u0000${link.sessionId}`,
                link.kind === 'verify' ? 'verify' : 'binding',
              );
            }
          }
          const nextJournalLinks = prLinksRes?.links
            ? indexPrSessionLinks(prLinksRes.links, titles)
            : new Map();
          const nextJournalActivities = prLinksRes?.links
            ? indexPrActivitiesFromLinks(prLinksRes.links)
            : new Map();
          if (linksPartial) {
            const previousVerifyLinks = new Map<
              string,
              readonly LinkedPrSession[]
            >();
            for (const [key, list] of journalLinksRef.current) {
              const kept = list.filter(
                (item) =>
                  journalLinkKindsRef.current.get(
                    `${key}\u0000${item.sessionId}`,
                  ) === 'verify',
              );
              if (kept.length) previousVerifyLinks.set(key, kept);
            }
            journalLinksRef.current = mergePrSessionLinkMaps(
              nextJournalLinks,
              previousVerifyLinks,
            );
            const previousVerifyActivities = new Map<
              string,
              DaemonSessionPrActivity
            >();
            for (const [key, activity] of journalActivityRef.current) {
              if (previousVerifyLinks.has(key)) {
                previousVerifyActivities.set(key, activity);
              }
            }
            journalActivityRef.current = mergePrActivityMaps(
              nextJournalActivities,
              previousVerifyActivities,
            );
            const combinedKinds = new Map(nextKinds);
            for (const [key, list] of previousVerifyLinks) {
              for (const item of list) {
                combinedKinds.set(`${key}\u0000${item.sessionId}`, 'verify');
              }
            }
            journalLinkKindsRef.current = combinedKinds;
          } else {
            journalLinksRef.current = nextJournalLinks;
            journalActivityRef.current = nextJournalActivities;
            journalLinkKindsRef.current = nextKinds;
          }
        }
        const finalLinks = mergePrSessionLinkMaps(
          journalLinksRef.current,
          sessionLinksRef.current,
        );
        const retainedOptimistic: typeof optimisticBoundSessionsRef.current.entries =
          [];
        for (const entry of optimisticBoundSessionsRef.current.entries) {
          const confirmed = finalLinks
            .get(entry.key)
            ?.some((item) => item.sessionId === entry.sessionId);
          if (confirmed) continue;
          if (entry.fresh || !sessionsAuthoritative) {
            appendUniqueSession(finalLinks, entry.key, {
              sessionId: entry.sessionId,
              label: shortSessionLabel(
                entry.sessionId,
                titles.get(entry.sessionId),
              ),
            });
            retainedOptimistic.push(
              sessionsAuthoritative ? { ...entry, fresh: false } : entry,
            );
          }
        }
        optimisticBoundSessionsRef.current.entries = retainedOptimistic;
        setLinksByPrUrl(finalLinks);

        const finalActivities = mergePrActivityMaps(
          journalActivityRef.current,
          sessionActivityRef.current,
        );
        setActivityByPrUrl(finalActivities);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [client, listPrLinks, workspaceCwd, refreshNonce]);

  const recordBoundSession = useCallback((prUrl: string, sessionId: string) => {
    const key = canonicalSessionPrBindingUrl(prUrl);
    if (!key) return;
    const existing = optimisticBoundSessionsRef.current.entries.find(
      (entry) => entry.key === key && entry.sessionId === sessionId,
    );
    if (existing) {
      existing.fresh = true;
    } else {
      optimisticBoundSessionsRef.current.entries.push({
        key,
        sessionId,
        fresh: true,
      });
    }
    setLinksByPrUrl((prev) => {
      const next = new Map<string, LinkedPrSession[]>();
      for (const [k, list] of prev) {
        next.set(k, [...list]);
      }
      appendUniqueSession(next, key, {
        sessionId,
        label: shortSessionLabel(
          sessionId,
          sessionTitlesRef.current.get(sessionId),
        ),
      });
      return next;
    });
  }, []);

  const stackSessions =
    snapshot?.client === client &&
    snapshot.workspaceCwd === workspaceCwd &&
    snapshot.complete === true
      ? snapshot.sessions
      : undefined;
  return { linksByPrUrl, activityByPrUrl, recordBoundSession, stackSessions };
}
