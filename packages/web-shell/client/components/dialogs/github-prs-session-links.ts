/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { canonicalSessionPrBindingUrl } from '../../utils/pr-command';
import {
  mergeSameHeadPrActivity,
  type MergeablePrActivity,
} from '../../utils/prAttention';

export interface LinkedPrSession {
  sessionId: string;
  label: string;
}

export interface RawPrLinkRecord {
  url: string;
  sessionId: string;
  activity?: MergeablePrActivity;
}

export function shortSessionLabel(sessionId: string, title?: string): string {
  const trimmed = title?.trim();
  if (trimmed) return trimmed;
  return sessionId.length > 10 ? sessionId.slice(0, 8) : sessionId;
}

export function appendUniqueSession(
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
    const key = canonicalSessionPrBindingUrl(link.url);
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
      const key = canonicalSessionPrBindingUrl(bound.url);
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

function pickNewerActivity(
  current: DaemonSessionPrActivity | undefined,
  candidate: MergeablePrActivity,
): DaemonSessionPrActivity {
  return mergeSameHeadPrActivity(current, candidate)!;
}

export function indexPrActivitiesFromLinks(
  links: readonly RawPrLinkRecord[],
): Map<string, DaemonSessionPrActivity> {
  const map = new Map<string, DaemonSessionPrActivity>();
  for (const link of links) {
    if (!link.url || !link.activity) continue;
    const key = canonicalSessionPrBindingUrl(link.url);
    if (!key) continue;
    map.set(key, pickNewerActivity(map.get(key), link.activity));
  }
  return map;
}

export function indexPrActivitiesFromSessions(
  sessions: readonly { prs?: readonly DaemonSessionPrInfo[] }[],
): Map<string, DaemonSessionPrActivity> {
  const map = new Map<string, DaemonSessionPrActivity>();
  for (const session of sessions) {
    if (!session.prs?.length) continue;
    for (const bound of session.prs) {
      if (!bound.url || !bound.activity) continue;
      const key = canonicalSessionPrBindingUrl(bound.url);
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
  const key = canonicalSessionPrBindingUrl(prUrl);
  return key ? (linksByPrUrl.get(key) ?? []) : [];
}
