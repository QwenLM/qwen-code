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
  const linksRef = useRef<ReadonlyMap<string, readonly LinkedPrSession[]>>(
    new Map(),
  );
  const activityRef = useRef<ReadonlyMap<string, DaemonSessionPrActivity>>(
    new Map(),
  );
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
    if (
      scopeRef.current.client !== client ||
      scopeRef.current.workspaceCwd !== workspaceCwd
    ) {
      scopeRef.current = { client, workspaceCwd };
      optimisticBoundSessionsRef.current = { workspaceCwd, entries: [] };
      sessionTitlesRef.current = new Map();
      linksRef.current = new Map();
      activityRef.current = new Map();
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
              return {
                ok: true,
                value: value ?? null,
                bindingsUsable: !(
                  bindingsPartial === true ||
                  (bindingsPartial === undefined && partial)
                ),
              };
            })
            .catch(() => ({
              ok: false,
              value: null,
              bindingsUsable: false,
            }))
        : Promise.resolve({
            ok: false,
            value: null,
            bindingsUsable: false,
          });
    const sessionsPromise: Promise<
      | {
          ok: true;
          value: {
            sessions: readonly DaemonSessionSummary[];
            complete: boolean;
          };
        }
      | { ok: false; value: null }
    > =
      typeof ws.listWorkspaceSessionsPage === 'function'
        ? Promise.resolve(ws.listWorkspaceSessionsPage({ pageSize: 100 }))
            .then((page) =>
              page && Array.isArray(page.sessions)
                ? {
                    ok: true as const,
                    value: {
                      sessions: page.sessions,
                      complete:
                        !page.nextCursor &&
                        page.truncated !== true &&
                        page.liveMergeFailed !== true,
                    },
                  }
                : { ok: false as const, value: null },
            )
            .catch(() => ({ ok: false as const, value: null }))
        : typeof ws.listWorkspaceSessions === 'function'
          ? Promise.resolve(ws.listWorkspaceSessions({ pageSize: 100 }))
              .then((sessions) =>
                Array.isArray(sessions)
                  ? {
                      ok: true as const,
                      value: { sessions, complete: true },
                    }
                  : { ok: false as const, value: null },
              )
              .catch(() => ({ ok: false as const, value: null }))
          : Promise.resolve({ ok: false as const, value: null });

    void Promise.all([prLinksPromise, sessionsPromise]).then(
      ([prLinksResult, sessionResult]) => {
        if (cancelled) return;
        const prLinksUsable = prLinksResult.ok && prLinksResult.bindingsUsable;
        const sessionsOk = sessionResult.ok;
        if (!prLinksUsable && !sessionsOk) return;
        const prLinksRes = prLinksUsable ? prLinksResult.value : null;
        const sessions = sessionsOk ? sessionResult.value.sessions : [];
        if (sessionsOk) {
          const titles = new Map<string, string>();
          for (const session of sessions) {
            if (session.displayName?.trim()) {
              titles.set(session.sessionId, session.displayName.trim());
            }
          }
          sessionTitlesRef.current = titles;
          setSnapshot({
            client,
            workspaceCwd,
            sessions,
            complete: sessionResult.value.complete,
          });
        }
        const titles = sessionTitlesRef.current;
        const fromLinks = prLinksRes?.links
          ? indexPrSessionLinks(prLinksRes.links, titles)
          : new Map<string, LinkedPrSession[]>();
        const fromSessions = sessionsOk
          ? indexPrLinksFromSessions(sessions)
          : new Map<string, LinkedPrSession[]>();
        const mergedLinks = mergePrSessionLinkMaps(fromLinks, fromSessions);
        const preserveMissing =
          !prLinksUsable || !sessionsOk || !sessionResult.value?.complete;
        const finalLinks = preserveMissing
          ? mergePrSessionLinkMaps(mergedLinks, linksRef.current)
          : mergedLinks;
        const retainedOptimistic: typeof optimisticBoundSessionsRef.current.entries =
          [];
        for (const entry of optimisticBoundSessionsRef.current.entries) {
          const confirmed = finalLinks
            .get(entry.key)
            ?.some((item) => item.sessionId === entry.sessionId);
          if (confirmed) continue;
          if (entry.fresh) {
            appendUniqueSession(finalLinks, entry.key, {
              sessionId: entry.sessionId,
              label: shortSessionLabel(
                entry.sessionId,
                titles.get(entry.sessionId),
              ),
            });
            retainedOptimistic.push({ ...entry, fresh: false });
          }
        }
        optimisticBoundSessionsRef.current.entries = retainedOptimistic;
        linksRef.current = finalLinks;
        setLinksByPrUrl(finalLinks);

        const activitiesFromLinks = prLinksRes?.links
          ? indexPrActivitiesFromLinks(prLinksRes.links)
          : new Map<string, DaemonSessionPrActivity>();
        const activitiesFromSessions = sessionsOk
          ? indexPrActivitiesFromSessions(sessions)
          : new Map<string, DaemonSessionPrActivity>();
        const mergedActivities = mergePrActivityMaps(
          activitiesFromLinks,
          activitiesFromSessions,
        );
        const finalActivities = preserveMissing
          ? mergePrActivityMaps(mergedActivities, activityRef.current)
          : mergedActivities;
        activityRef.current = finalActivities;
        setActivityByPrUrl(finalActivities);
      },
    );

    return () => {
      cancelled = true;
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
