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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafePrActivity(value: unknown): value is MergeablePrActivity {
  if (!isRecord(value)) return false;
  for (const field of ['observedAt', 'commentsObservedAt', 'headSha']) {
    if (value[field] !== undefined && typeof value[field] !== 'string') {
      return false;
    }
  }
  for (const field of [
    'failingChecks',
    'pendingChecks',
    'approvedBy',
    'changesRequestedBy',
  ]) {
    const list = value[field];
    if (
      list !== undefined &&
      (!Array.isArray(list) || !list.every((item) => typeof item === 'string'))
    ) {
      return false;
    }
  }
  const authors = value['unresolvedReviewThreadAuthors'];
  if (
    authors !== undefined &&
    (!Array.isArray(authors) || !authors.every((item) => isRecord(item)))
  ) {
    return false;
  }
  for (const field of ['latestComment', 'verification', 'inboxAttention']) {
    if (
      value[field] !== undefined &&
      value[field] !== null &&
      !isRecord(value[field])
    ) {
      return false;
    }
  }
  return true;
}

export function shortSessionLabel(sessionId: string, title?: unknown): string {
  const id = typeof sessionId === 'string' ? sessionId : '';
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (trimmed) return trimmed;
  return id.length > 10 ? id.slice(0, 8) : id;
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
  if (!Array.isArray(links)) return map;
  for (const link of links) {
    if (
      !isRecord(link) ||
      !nonEmptyString(link.url) ||
      !nonEmptyString(link.sessionId)
    ) {
      continue;
    }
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
  if (!Array.isArray(sessions)) return map;
  for (const session of sessions) {
    if (
      !isRecord(session) ||
      !nonEmptyString(session.sessionId) ||
      !Array.isArray(session.prs)
    ) {
      continue;
    }
    for (const bound of session.prs) {
      if (!isRecord(bound) || !nonEmptyString(bound.url)) continue;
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
  if (!Array.isArray(links)) return map;
  for (const link of links) {
    if (
      !isRecord(link) ||
      !nonEmptyString(link.url) ||
      !isSafePrActivity(link.activity)
    ) {
      continue;
    }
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
  if (!Array.isArray(sessions)) return map;
  for (const session of sessions) {
    if (!isRecord(session) || !Array.isArray(session.prs)) continue;
    for (const bound of session.prs) {
      if (
        !isRecord(bound) ||
        !nonEmptyString(bound.url) ||
        !isSafePrActivity(bound.activity)
      ) {
        continue;
      }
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
  for (const [key, activity] of primary) {
    if (isSafePrActivity(activity)) merged.set(key, activity);
  }
  for (const [key, activity] of fallback) {
    if (!isSafePrActivity(activity)) continue;
    merged.set(key, pickNewerActivity(merged.get(key), activity));
  }
  return merged;
}

export function findLinkedSessionsForPr(
  linksByPrUrl: ReadonlyMap<string, readonly LinkedPrSession[]>,
  prUrl: string,
): readonly LinkedPrSession[] {
  if (!nonEmptyString(prUrl) || linksByPrUrl.size === 0) return [];
  const key = canonicalSessionPrBindingUrl(prUrl);
  return key ? (linksByPrUrl.get(key) ?? []) : [];
}
