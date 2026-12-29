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
  const sessionTitlesRef = useRef<Map<string, string>>(new Map());
  const optimisticBoundSessionsRef = useRef<{
    workspaceCwd: string;
    entries: Array<{ key: string; sessionId: string }>;
  }>({ workspaceCwd, entries: [] });

  useEffect(() => {
    let cancelled = false;
    if (optimisticBoundSessionsRef.current.workspaceCwd !== workspaceCwd) {
      optimisticBoundSessionsRef.current = { workspaceCwd, entries: [] };
    }
    sessionTitlesRef.current = new Map();
    const ws = client.workspaceByCwd(workspaceCwd);
    const prLinksPromise =
      typeof listPrLinks === 'function'
        ? Promise.resolve(listPrLinks(workspaceCwd)).catch(() => null)
        : Promise.resolve(null);
    const sessionsPromise: Promise<{
      sessions: readonly DaemonSessionSummary[];
      complete: boolean;
    } | null> =
      typeof ws.listWorkspaceSessionsPage === 'function'
        ? Promise.resolve(ws.listWorkspaceSessionsPage({ pageSize: 100 }))
            .then((page) =>
              page && Array.isArray(page.sessions)
                ? {
                    sessions: page.sessions,
                    complete:
                      !page.nextCursor &&
                      page.truncated !== true &&
                      page.liveMergeFailed !== true,
                  }
                : null,
            )
            .catch(() => null)
        : typeof ws.listWorkspaceSessions === 'function'
          ? Promise.resolve(ws.listWorkspaceSessions({ pageSize: 100 }))
              .then((sessions) =>
                Array.isArray(sessions) ? { sessions, complete: true } : null,
              )
              .catch(() => null)
          : Promise.resolve(null);

    void Promise.all([prLinksPromise, sessionsPromise]).then(
      ([prLinksRes, sessionResult]) => {
        if (cancelled) return;
        const sessions = sessionResult?.sessions ?? null;
        const complete = sessionResult?.complete === true;
        const titles = new Map<string, string>();
        if (Array.isArray(sessions)) {
          for (const session of sessions) {
            if (session.displayName?.trim()) {
              titles.set(session.sessionId, session.displayName.trim());
            }
          }
        }
        setSnapshot({
          client,
          workspaceCwd,
          ...(Array.isArray(sessions) ? { sessions } : {}),
          complete,
        });
        sessionTitlesRef.current = titles;
        const fromLinks = prLinksRes
          ? indexPrSessionLinks(prLinksRes.links, titles)
          : new Map<string, LinkedPrSession[]>();
        const fromSessions = Array.isArray(sessions)
          ? indexPrLinksFromSessions(sessions)
          : new Map<string, LinkedPrSession[]>();
        const mergedLinks = mergePrSessionLinkMaps(fromLinks, fromSessions);
        for (const entry of optimisticBoundSessionsRef.current.entries) {
          appendUniqueSession(mergedLinks, entry.key, {
            sessionId: entry.sessionId,
            label: shortSessionLabel(
              entry.sessionId,
              titles.get(entry.sessionId),
            ),
          });
        }
        setLinksByPrUrl(mergedLinks);

        const activitiesFromLinks = prLinksRes
          ? indexPrActivitiesFromLinks(prLinksRes.links)
          : new Map<string, DaemonSessionPrActivity>();
        const activitiesFromSessions = Array.isArray(sessions)
          ? indexPrActivitiesFromSessions(sessions)
          : new Map<string, DaemonSessionPrActivity>();
        setActivityByPrUrl(
          mergePrActivityMaps(activitiesFromLinks, activitiesFromSessions),
        );
      },
    );

    return () => {
      cancelled = true;
    };
  }, [client, listPrLinks, workspaceCwd, refreshNonce]);

  const recordBoundSession = useCallback((prUrl: string, sessionId: string) => {
    const key = canonicalSessionPrBindingUrl(prUrl);
    if (!key) return;
    if (
      !optimisticBoundSessionsRef.current.entries.some(
        (entry) => entry.key === key && entry.sessionId === sessionId,
      )
    ) {
      optimisticBoundSessionsRef.current.entries.push({ key, sessionId });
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
