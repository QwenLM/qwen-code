/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { canonicalSessionPrUrl } from '../../utils/pr-command';

export interface LinkedPrSession {
  sessionId: string;
  workspaceCwd: string;
  label: string;
  role?: string;
  kind: 'binding' | 'session' | 'verify';
}

export interface RawPrLinkRecord {
  url: string;
  sessionId: string;
  kind: 'binding' | 'session' | 'verify';
  role?: string;
}

function shortSessionLabel(sessionId: string, title?: string): string {
  const trimmed = title?.trim();
  if (trimmed) return trimmed;
  return sessionId.length > 10 ? sessionId.slice(0, 8) : sessionId;
}

function appendUniqueSession(
  map: Map<string, LinkedPrSession[]>,
  key: string,
  entry: LinkedPrSession,
): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [entry]);
    return;
  }
  if (existing.some((item) => item.sessionId === entry.sessionId)) return;
  existing.push(entry);
}

export function indexPrSessionLinks(
  links: readonly RawPrLinkRecord[],
  workspaceCwd: string,
  sessionTitles?: ReadonlyMap<string, string>,
): Map<string, LinkedPrSession[]> {
  const map = new Map<string, LinkedPrSession[]>();
  for (const link of links) {
    if (!link.url || !link.sessionId) continue;
    const key = canonicalSessionPrUrl(link.url);
    if (!key) continue;
    appendUniqueSession(map, key, {
      sessionId: link.sessionId,
      workspaceCwd,
      label: shortSessionLabel(
        link.sessionId,
        sessionTitles?.get(link.sessionId),
      ),
      ...(link.role ? { role: link.role } : {}),
      kind: link.kind,
    });
  }
  return map;
}

export function indexPrLinksFromSessions(
  sessions: readonly DaemonSessionSummary[],
  workspaceCwd: string,
): Map<string, LinkedPrSession[]> {
  const map = new Map<string, LinkedPrSession[]>();
  for (const session of sessions) {
    if (!session.prs?.length) continue;
    for (const bound of session.prs) {
      if (!bound.url) continue;
      const key = canonicalSessionPrUrl(bound.url);
      if (!key) continue;
      appendUniqueSession(map, key, {
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd || workspaceCwd,
        label: shortSessionLabel(session.sessionId, session.displayName),
        kind: 'session',
      });
    }
  }
  return map;
}

export function mergePrSessionLinkMaps(
  primary: ReadonlyMap<string, readonly LinkedPrSession[]>,
  fallback: ReadonlyMap<string, readonly LinkedPrSession[]>,
): Map<string, LinkedPrSession[]> {
  const merged = new Map<string, LinkedPrSession[]>();
  for (const [key, list] of primary) {
    for (const item of list) appendUniqueSession(merged, key, item);
  }
  for (const [key, list] of fallback) {
    for (const item of list) appendUniqueSession(merged, key, item);
  }
  return merged;
}

export function findLinkedSessionsForPr(
  linksByPrUrl: ReadonlyMap<string, readonly LinkedPrSession[]>,
  prUrl: string,
): readonly LinkedPrSession[] {
  if (!prUrl || linksByPrUrl.size === 0) return [];
  const key = canonicalSessionPrUrl(prUrl);
  return key ? (linksByPrUrl.get(key) ?? []) : [];
}

export function useWorkspacePrSessionLinks(workspaceCwd: string) {
  const workspace = useWorkspace();
  const client = workspace.client;
  const listPrLinks = workspace.actions?.listPrLinks;
  const [linksByPrUrl, setLinksByPrUrl] = useState<
    ReadonlyMap<string, readonly LinkedPrSession[]>
  >(() => new Map());
  const sessionTitlesRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    let cancelled = false;
    sessionTitlesRef.current = new Map();
    const ws = client.workspaceByCwd(workspaceCwd);
    const prLinksPromise =
      typeof listPrLinks === 'function'
        ? Promise.resolve(listPrLinks(workspaceCwd)).catch(() => null)
        : Promise.resolve(null);
    const sessionsPromise =
      typeof ws.listWorkspaceSessions === 'function'
        ? Promise.resolve(ws.listWorkspaceSessions({ pageSize: 100 })).catch(
            () => null,
          )
        : Promise.resolve(null);

    void Promise.all([prLinksPromise, sessionsPromise]).then(
      ([prLinksRes, sessions]) => {
        if (cancelled) return;
        const titles = new Map<string, string>();
        if (Array.isArray(sessions)) {
          for (const session of sessions) {
            if (session.displayName?.trim()) {
              titles.set(session.sessionId, session.displayName.trim());
            }
          }
        }
        sessionTitlesRef.current = titles;
        const fromLinks = prLinksRes
          ? indexPrSessionLinks(prLinksRes.links, workspaceCwd, titles)
          : new Map<string, LinkedPrSession[]>();
        const fromSessions = Array.isArray(sessions)
          ? indexPrLinksFromSessions(sessions, workspaceCwd)
          : new Map<string, LinkedPrSession[]>();
        setLinksByPrUrl(mergePrSessionLinkMaps(fromLinks, fromSessions));
      },
    );

    return () => {
      cancelled = true;
    };
  }, [client, listPrLinks, workspaceCwd]);

  const recordBoundSession = useCallback(
    (prUrl: string, sessionId: string) => {
      const key = canonicalSessionPrUrl(prUrl);
      if (!key) return;
      setLinksByPrUrl((prev) => {
        const next = new Map<string, LinkedPrSession[]>();
        for (const [k, list] of prev) {
          next.set(k, [...list]);
        }
        appendUniqueSession(next, key, {
          sessionId,
          workspaceCwd,
          label: shortSessionLabel(
            sessionId,
            sessionTitlesRef.current.get(sessionId),
          ),
          kind: 'binding',
        });
        return next;
      });
    },
    [workspaceCwd],
  );

  return { linksByPrUrl, recordBoundSession };
}
