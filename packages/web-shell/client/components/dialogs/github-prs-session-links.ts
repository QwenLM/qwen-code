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
import { canonicalSessionPrUrl } from '../../utils/pr-command';

export interface LinkedPrSession {
  sessionId: string;
  label: string;
}

export interface RawPrLinkRecord {
  url: string;
  sessionId: string;
  activity?: DaemonSessionPrActivity;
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
  sessionTitles?: ReadonlyMap<string, string>,
): Map<string, LinkedPrSession[]> {
  const map = new Map<string, LinkedPrSession[]>();
  for (const link of links) {
    if (!link.url || !link.sessionId) continue;
    const key = canonicalSessionPrUrl(link.url);
    if (!key) continue;
    appendUniqueSession(map, key, {
      sessionId: link.sessionId,
      label: shortSessionLabel(
        link.sessionId,
        sessionTitles?.get(link.sessionId),
      ),
    });
  }
  return map;
}

export function indexPrLinksFromSessions(
  sessions: readonly DaemonSessionSummary[],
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
        label: shortSessionLabel(session.sessionId, session.displayName),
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

function mergeDefinedActivityFields(
  base: DaemonSessionPrActivity,
  overlay: DaemonSessionPrActivity,
): DaemonSessionPrActivity {
  const definedOverlay = Object.fromEntries(
    Object.entries(overlay).filter(([, value]) => value !== undefined),
  ) as Partial<DaemonSessionPrActivity>;
  return { ...base, ...definedOverlay };
}

function pickNewerActivity(
  current: DaemonSessionPrActivity | undefined,
  candidate: DaemonSessionPrActivity,
): DaemonSessionPrActivity {
  if (!current) return candidate;
  const currentTs = Date.parse(current.observedAt ?? '');
  const candidateTs = Date.parse(candidate.observedAt ?? '');
  if (Number.isNaN(candidateTs)) {
    return Number.isNaN(currentTs)
      ? mergeDefinedActivityFields(current, candidate)
      : current;
  }
  if (Number.isNaN(currentTs) || candidateTs > currentTs) {
    return candidate;
  }
  if (candidateTs === currentTs) {
    return mergeDefinedActivityFields(current, candidate);
  }
  return current;
}

export function indexPrActivitiesFromLinks(
  links: readonly RawPrLinkRecord[],
): Map<string, DaemonSessionPrActivity> {
  const map = new Map<string, DaemonSessionPrActivity>();
  for (const link of links) {
    if (!link.url || !link.activity) continue;
    const key = canonicalSessionPrUrl(link.url);
    if (!key) continue;
    map.set(key, pickNewerActivity(map.get(key), link.activity));
  }
  return map;
}

export function indexPrActivitiesFromSessions(
  sessions: readonly DaemonSessionSummary[],
): Map<string, DaemonSessionPrActivity> {
  const map = new Map<string, DaemonSessionPrActivity>();
  for (const session of sessions) {
    if (!session.prs?.length) continue;
    for (const bound of session.prs) {
      if (!bound.url || !bound.activity) continue;
      const key = canonicalSessionPrUrl(bound.url);
      if (!key) continue;
      map.set(key, pickNewerActivity(map.get(key), bound.activity));
    }
  }
  return map;
}

export function mergePrActivityMaps(
  primary: ReadonlyMap<string, DaemonSessionPrActivity>,
  fallback: ReadonlyMap<string, DaemonSessionPrActivity>,
): Map<string, DaemonSessionPrActivity> {
  const merged = new Map<string, DaemonSessionPrActivity>();
  for (const [key, activity] of primary) merged.set(key, activity);
  for (const [key, activity] of fallback) {
    merged.set(key, pickNewerActivity(merged.get(key), activity));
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
  const [activityByPrUrl, setActivityByPrUrl] = useState<
    ReadonlyMap<string, DaemonSessionPrActivity>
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
          ? indexPrSessionLinks(prLinksRes.links, titles)
          : new Map<string, LinkedPrSession[]>();
        const fromSessions = Array.isArray(sessions)
          ? indexPrLinksFromSessions(sessions)
          : new Map<string, LinkedPrSession[]>();
        setLinksByPrUrl(mergePrSessionLinkMaps(fromLinks, fromSessions));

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
  }, [client, listPrLinks, workspaceCwd]);

  const recordBoundSession = useCallback((prUrl: string, sessionId: string) => {
    const key = canonicalSessionPrUrl(prUrl);
    if (!key) return;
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

  return { linksByPrUrl, activityByPrUrl, recordBoundSession };
}
